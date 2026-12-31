import { z } from "zod";
import { asyncHandler } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { httpUrl, objectIdString } from "../../lib/schemas.js";
import { LISTING_CONDITIONS } from "../../lib/constants.js";
import { logAudit } from "../../services/notificationService.js";
import {
  adminListListings,
  archiveSellerListing,
  createListing,
  getPublicFilterFacets,
  getPublicListing,
  getSellerListing,
  listSellerListings,
  moderateListing,
  removeListingAsAdmin,
  searchPublicListings,
  setListingFeatured,
  updateSellerListing,
} from "./service.js";

const priceSchema = z.union([z.number(), z.string().trim().min(1).max(24)]);

const listingBase = {
  title: z.string().trim().min(5, "Title must be at least 5 characters").max(120),
  description: z.string().trim().min(20, "Description must be at least 20 characters").max(3000),
  categoryId: objectIdString,
  condition: z.enum(LISTING_CONDITIONS),
  price: priceSchema,
  currency: z.string().trim().length(3).optional(),
  location: z.string().trim().min(2).max(80),
  images: z.array(httpUrl).min(1, "At least one image is required").max(6, "At most 6 images are allowed"),
};

const createListingSchema = z.object(listingBase).strict();

const updateListingSchema = z
  .object({
    title: listingBase.title.optional(),
    description: listingBase.description.optional(),
    categoryId: objectIdString.optional(),
    condition: z.enum(LISTING_CONDITIONS).optional(),
    price: priceSchema.optional(),
    currency: z.string().trim().length(3).optional(),
    location: listingBase.location.optional(),
    images: listingBase.images.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "At least one field is required" });

const moderationSchema = z
  .object({
    status: z.enum(["approved", "rejected", "pending"]),
    note: z.string().trim().max(300).optional().default(""),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.status === "rejected" && value.note.length < 3) {
      ctx.addIssue({ code: "custom", path: ["note"], message: "A short reason is required when rejecting a listing" });
    }
  });

const featureSchema = z.object({ featured: z.boolean() }).strict();
const removeSchema = z.object({ note: z.string().trim().max(300).optional().default("") }).strict();

/* ------------------------------ Public ------------------------------ */

export const searchListingsHandler = asyncHandler(async (req, res) => {
  const result = await searchPublicListings(req.db, req.query);
  res.json({ success: true, data: result });
});

export const getListingHandler = asyncHandler(async (req, res) => {
  const listing = await getPublicListing(req.db, req.params.id);
  res.json({ success: true, data: { listing } });
});

export const getListingFacetsHandler = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getPublicFilterFacets(req.db) });
});

/* ------------------------------ Seller ------------------------------ */

export const sellerListListingsHandler = asyncHandler(async (req, res) => {
  const result = await listSellerListings(req.db, req.user.id, req.query);
  res.json({ success: true, data: result });
});

export const sellerCreateListingHandler = asyncHandler(async (req, res) => {
  const input = validate(createListingSchema, req.body, "Listing");
  const listing = await createListing(req.db, req.user, input);
  res.status(201).json({ success: true, data: { listing } });
});

export const sellerGetListingHandler = asyncHandler(async (req, res) => {
  const listing = await getSellerListing(req.db, req.user.id, req.params.id);
  res.json({ success: true, data: { listing } });
});

export const sellerUpdateListingHandler = asyncHandler(async (req, res) => {
  const input = validate(updateListingSchema, req.body, "Listing");
  const listing = await updateSellerListing(req.db, req.user, req.params.id, input);
  res.json({ success: true, data: { listing } });
});

export const sellerDeleteListingHandler = asyncHandler(async (req, res) => {
  const result = await archiveSellerListing(req.db, req.user, req.params.id);
  res.json({ success: true, data: result });
});

/* ------------------------------ Admin ------------------------------ */

export const adminListListingsHandler = asyncHandler(async (req, res) => {
  const result = await adminListListings(req.db, req.query);
  res.json({ success: true, data: result });
});

export const adminModerateListingHandler = asyncHandler(async (req, res) => {
  const input = validate(moderationSchema, req.body, "Moderation");
  const listing = await moderateListing(req.db, req.user, req.params.id, input);
  await logAudit(req.db, {
    adminId: req.user.id,
    action: `listing.${input.status}`,
    entityType: "listing",
    entityId: req.params.id,
    details: { note: input.note },
  });
  res.json({ success: true, data: { listing } });
});

export const adminFeatureListingHandler = asyncHandler(async (req, res) => {
  const input = validate(featureSchema, req.body, "Feature");
  const listing = await setListingFeatured(req.db, req.params.id, input.featured);
  await logAudit(req.db, {
    adminId: req.user.id,
    action: input.featured ? "listing.feature" : "listing.unfeature",
    entityType: "listing",
    entityId: req.params.id,
  });
  res.json({ success: true, data: { listing } });
});

export const adminRemoveListingHandler = asyncHandler(async (req, res) => {
  const input = validate(removeSchema, req.body ?? {}, "Remove");
  const result = await removeListingAsAdmin(req.db, req.user, req.params.id, input);
  await logAudit(req.db, {
    adminId: req.user.id,
    action: "listing.remove",
    entityType: "listing",
    entityId: req.params.id,
    details: { note: input.note },
  });
  res.json({ success: true, data: result });
});
