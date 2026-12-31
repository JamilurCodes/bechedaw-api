import { ObjectId } from "mongodb";
import { badRequest } from "./errors.js";

export const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

export function isObjectIdString(value) {
  return typeof value === "string" && OBJECT_ID_RE.test(value);
}

/** Returns an ObjectId or null without throwing. */
export function tryObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (!isObjectIdString(value)) return null;
  try {
    return new ObjectId(value);
  } catch {
    return null;
  }
}

/** Parse a route/body id, throwing a clean 400 when invalid. */
export function parseObjectId(value, label = "id") {
  const oid = tryObjectId(value);
  if (!oid) throw badRequest(`Invalid ${label}`, "INVALID_ID");
  return oid;
}

/** MongoDB filter for Better Auth users whose `_id` is an ObjectId hex string. */
export function userObjectIdFilter(userId) {
  const oid = tryObjectId(userId);
  return oid ? { _id: oid } : null;
}
