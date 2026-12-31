import { Router } from "express";
import { z } from "zod";
import verifyToken from "../../middleware/verifyToken.js";
import { asyncHandler } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { httpUrl } from "../../lib/schemas.js";
import { getMe, updateProfile } from "./service.js";

const phoneSchema = z
  .string()
  .trim()
  .regex(/^[0-9+\-\s()]{6,20}$/, "Enter a valid phone number (6–20 digits)");

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
    profileImage: z.union([httpUrl, z.literal("")]).optional(),
    phone: z.union([phoneSchema, z.literal("")]).optional(),
    address: z.string().trim().max(250).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "At least one field is required" });

const router = Router();
router.use(verifyToken);

router.get(
  "/me",
  asyncHandler(async (req, res) => {
    const user = await getMe(req.db, req.user);
    res.json({ success: true, data: { user } });
  }),
);

router.patch(
  "/me",
  asyncHandler(async (req, res) => {
    const input = validate(updateProfileSchema, req.body, "Profile");
    const user = await updateProfile(req.db, req.user, input);
    res.json({ success: true, data: { user } });
  }),
);

export default router;
