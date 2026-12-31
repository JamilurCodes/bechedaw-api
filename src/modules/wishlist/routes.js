import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { asyncHandler, notFound, badRequest } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";
import { hydrateListings } from "../listings/serializer.js";

const MAX_WISHLIST = 200;

/** Mounted at /api/wishlist — always scoped to the authenticated user's own document. */
const router = Router();
router.use(verifyToken);

async function loadUser(db, userId) {
  const oid = tryObjectId(userId);
  if (!oid) throw notFound("Account not found");
  return db.collection("users").findOne({ _id: oid });
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const user = await loadUser(req.db, req.user.id);
    if (!user) throw notFound("Account not found");
    const ids = Array.isArray(user.wishlist) ? user.wishlist : [];
    const oids = ids.map((id) => tryObjectId(id)).filter(Boolean);
    let items = [];
    if (oids.length) {
      const docs = await req.db
        .collection("listings")
        .find({ _id: { $in: oids }, status: "approved", archivedAt: null })
        .toArray();
      const order = new Map(ids.map((id, index) => [String(id), index]));
      const hydrated = await hydrateListings(req.db, docs);
      items = hydrated.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    }
    res.json({ success: true, data: { items, count: items.length } });
  }),
);

router.post(
  "/:listingId",
  asyncHandler(async (req, res) => {
    const oid = tryObjectId(req.params.listingId);
    if (!oid) throw badRequest("Invalid listing id", "INVALID_ID");
    const listing = await req.db
      .collection("listings")
      .findOne({ _id: oid, status: "approved", archivedAt: null });
    if (!listing) throw notFound("Listing is not available");

    const user = await loadUser(req.db, req.user.id);
    if (!user) throw notFound("Account not found");
    const existing = Array.isArray(user.wishlist) ? user.wishlist : [];
    if (existing.includes(String(oid))) {
      return res.json({ success: true, data: { added: false, count: existing.length } });
    }
    if (existing.length >= MAX_WISHLIST) {
      throw badRequest("Your wishlist is full. Remove an item before adding more.", "WISHLIST_FULL");
    }
    const updated = await req.db
      .collection("users")
      .findOneAndUpdate(
        { _id: user._id },
        { $addToSet: { wishlist: String(oid) } },
        { returnDocument: "after" },
      );
    const count = Array.isArray(updated?.wishlist) ? updated.wishlist.length : existing.length + 1;
    res.status(201).json({ success: true, data: { added: true, count } });
  }),
);

router.delete(
  "/:listingId",
  asyncHandler(async (req, res) => {
    const oid = tryObjectId(req.params.listingId);
    if (!oid) throw badRequest("Invalid listing id", "INVALID_ID");
    const updated = await req.db
      .collection("users")
      .findOneAndUpdate(
        { _id: tryObjectId(req.user.id) },
        { $pull: { wishlist: String(oid) } },
        { returnDocument: "after" },
      );
    const before = Array.isArray(req.userDoc?.wishlist) ? req.userDoc.wishlist.length : 0;
    const count = Array.isArray(updated?.wishlist) ? updated.wishlist.length : 0;
    res.json({ success: true, data: { removed: count < before, count } });
  }),
);

export default router;
