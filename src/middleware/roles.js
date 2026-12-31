import { forbidden, unauthorized } from "../lib/errors.js";

/** Require one of the given roles on `req.user` (set by verifyToken). */
export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(forbidden("You do not have permission to perform this action"));
    }
    return next();
  };
}

export function requireAdmin(req, _res, next) {
  if (!req.user) return next(unauthorized());
  if (req.user.role !== "admin") return next(forbidden("Admin access required"));
  return next();
}

/** Sellers can use seller tools only after admin approval. */
export function requireApprovedSeller(req, _res, next) {
  if (!req.user) return next(unauthorized());
  if (req.user.role !== "seller") return next(forbidden("Seller account required"));
  if (req.user.sellerStatus !== "approved") {
    return next(
      forbidden(
        "Your seller account is not approved yet",
        "SELLER_NOT_APPROVED",
      ),
    );
  }
  return next();
}

/** Buyer features: any active authenticated account (approved sellers may also buy). */
export function requireBuyer(req, _res, next) {
  if (!req.user) return next(unauthorized());
  return next();
}
