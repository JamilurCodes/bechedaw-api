import { z } from "zod";
import { asyncHandler, notFound } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { objectIdString } from "../../lib/schemas.js";
import { privateStorage } from "../../services/privateStorage.js";
import {
  approveApplication,
  approveSellerAccount,
  getApplicationAdmin,
  getApplicationDocument,
  getMyApplication,
  listApplicationsAdmin,
  listSellerAccounts,
  promoteBuyerToSeller,
  rejectApplication,
  rejectSellerAccount,
  submitApplication,
} from "./service.js";

const submitSchema = z
  .object({
    businessName: z.string().trim().min(2, "Business name must be at least 2 characters").max(80),
    businessDescription: z
      .string()
      .trim()
      .min(20, "Please describe your business in at least 20 characters")
      .max(1000),
    documentId: objectIdString,
  })
  .strict();

const decisionSchema = z
  .object({
    note: z.string().trim().max(300).optional().default(""),
  })
  .strict();

const rejectSchema = z
  .object({
    note: z.string().trim().min(3, "Please provide a short reason").max(300),
  })
  .strict();

const promoteSchema = z
  .object({
    businessName: z.string().trim().min(2).max(80).optional(),
    note: z.string().trim().max(300).optional().default(""),
  })
  .strict();

/* ---------------------------- Applicant ---------------------------- */

export const submitApplicationHandler = asyncHandler(async (req, res) => {
  const input = validate(submitSchema, req.body, "Application");
  const application = await submitApplication(req.db, req.user, input);
  res.status(201).json({ success: true, data: { application } });
});

export const getMyApplicationHandler = asyncHandler(async (req, res) => {
  const application = await getMyApplication(req.db, req.user.id);
  res.json({ success: true, data: { application } });
});

/* ------------------------------ Admin ------------------------------ */

export const adminListApplicationsHandler = asyncHandler(async (req, res) => {
  const result = await listApplicationsAdmin(req.db, req.query);
  res.json({ success: true, data: result });
});

export const adminGetApplicationHandler = asyncHandler(async (req, res) => {
  const application = await getApplicationAdmin(req.db, req.params.id);
  res.json({ success: true, data: { application } });
});

export const adminApproveApplicationHandler = asyncHandler(async (req, res) => {
  const input = validate(decisionSchema, req.body ?? {}, "Decision");
  const application = await approveApplication(req.db, req.user, req.params.id, input);
  res.json({ success: true, data: { application } });
});

export const adminRejectApplicationHandler = asyncHandler(async (req, res) => {
  const input = validate(rejectSchema, req.body, "Decision");
  const application = await rejectApplication(req.db, req.user, req.params.id, input);
  res.json({ success: true, data: { application } });
});

export const adminDownloadDocumentHandler = asyncHandler(async (req, res) => {
  const { upload } = await getApplicationDocument(req.db, req.params.id);
  let stream;
  try {
    stream = await privateStorage.createReadStream(upload.storageKey);
  } catch {
    throw notFound("Verification document file is missing from storage");
  }
  res.setHeader("Content-Type", upload.mimeType || "application/octet-stream");
  if (upload.size) res.setHeader("Content-Length", String(upload.size));
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(upload.originalName || "document")}`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  stream.on("error", () => {
    if (!res.headersSent) res.status(500).json({ success: false, error: { code: "STREAM_ERROR", message: "Could not read document" } });
    else res.end();
  });
  stream.pipe(res);
});

export const adminListSellersHandler = asyncHandler(async (req, res) => {
  const result = await listSellerAccounts(req.db, req.query);
  res.json({ success: true, data: result });
});

export const adminApproveSellerHandler = asyncHandler(async (req, res) => {
  const input = validate(decisionSchema, req.body ?? {}, "Decision");
  const user = await approveSellerAccount(req.db, req.user, req.params.userId, input);
  res.json({ success: true, data: { user } });
});

export const adminRejectSellerHandler = asyncHandler(async (req, res) => {
  const input = validate(rejectSchema, req.body, "Decision");
  const user = await rejectSellerAccount(req.db, req.user, req.params.userId, input);
  res.json({ success: true, data: { user } });
});

export const adminPromoteSellerHandler = asyncHandler(async (req, res) => {
  const input = validate(promoteSchema, req.body ?? {}, "Promotion");
  const user = await promoteBuyerToSeller(req.db, req.user, req.params.userId, input);
  res.json({ success: true, data: { user } });
});
