import { getDatabase } from "../config/db.js";

export default function databaseMiddleware(_req, _res, next) {
  try {
    _req.db = getDatabase();
    next();
  } catch (error) {
    next(error);
  }
}
