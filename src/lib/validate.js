import { AppError } from "./errors.js";

/**
 * Validate untrusted input with a zod schema and throw a clean 400.
 * The returned value is the parsed/allowlisted data — never use the raw input.
 */
export function validate(schema, data, label = "Input") {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const first = issues[0];
    const message = first
      ? `${label}: ${first.path ? `${first.path} — ` : ""}${first.message}`
      : `${label} is invalid`;
    throw new AppError(400, message, "VALIDATION_ERROR", issues);
  }
  return result.data;
}

export function parsePagination(query, { defaultLimit = 12, maxLimit = 48 } = {}) {
  const page = Math.max(1, Number.parseInt(String(query.page ?? "1"), 10) || 1);
  const rawLimit = Number.parseInt(String(query.limit ?? String(defaultLimit)), 10);
  const limit = Math.min(maxLimit, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

export function cleanString(value) {
  return typeof value === "string" ? value.replace(/\0/g, "").trim() : "";
}

export function toBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return fallback;
}
