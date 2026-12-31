import { z } from "zod";

export function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export const httpUrl = z
  .string()
  .trim()
  .min(1, "URL is required")
  .max(500)
  .refine(isHttpUrl, "Must be a valid http(s) URL");

export const optionalHttpUrl = z.union([httpUrl, z.literal("")]).optional();

export const objectIdString = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{24}$/, "Invalid id");

export const paginationQuery = {
  page: z.coerce.number().int().min(1).max(100000).optional(),
  limit: z.coerce.number().int().min(1).max(48).optional(),
};

export const optionalTrimmed = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .optional();
