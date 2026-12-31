import { z } from "zod";
import { validate } from "../../lib/validate.js";
import { asyncHandler } from "../../lib/errors.js";
import { httpUrl, optionalHttpUrl } from "../../lib/schemas.js";
import {
  createCategory,
  deleteCategory,
  getPublicCategoryBySlug,
  listAllCategoriesAdmin,
  listPublicCategories,
  updateCategory,
} from "./service.js";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug may contain lowercase letters, numbers and hyphens");

const createSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(60),
    slug: slugSchema.optional(),
    description: z.string().trim().max(300).optional().default(""),
    image: optionalHttpUrl,
    isActive: z.boolean().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().trim().min(2).max(60).optional(),
    slug: slugSchema.optional(),
    description: z.string().trim().max(300).optional(),
    image: z.union([httpUrl, z.literal("")]).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const listPublicCategoriesHandler = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { categories: await listPublicCategories(req.db) } });
});

export const getPublicCategoryHandler = asyncHandler(async (req, res) => {
  const category = await getPublicCategoryBySlug(req.db, req.params.slug);
  res.json({ success: true, data: { category } });
});

export const adminListCategoriesHandler = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { categories: await listAllCategoriesAdmin(req.db) } });
});

export const adminCreateCategoryHandler = asyncHandler(async (req, res) => {
  const input = validate(createSchema, req.body, "Category");
  const category = await createCategory(req.db, input);
  res.status(201).json({ success: true, data: { category } });
});

export const adminUpdateCategoryHandler = asyncHandler(async (req, res) => {
  const input = validate(updateSchema, req.body, "Category");
  const category = await updateCategory(req.db, req.params.id, input);
  res.json({ success: true, data: { category } });
});

export const adminDeleteCategoryHandler = asyncHandler(async (req, res) => {
  const result = await deleteCategory(req.db, req.params.id);
  res.json({ success: true, data: result });
});
