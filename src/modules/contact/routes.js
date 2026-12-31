import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { contactLimiter } from "../../middleware/rateLimit.js";
import { sendContactEmail } from "../../services/emailService.js";

export const CONTACT_TOPICS = [
  "General question",
  "Order or payment issue",
  "Seller application",
  "Report a listing or review",
  "Account access",
];

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(5, "Please enter a valid email address")
  .max(254, "Email address is too long")
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please enter a valid email address");

const contactSchema = z
  .object({
    name: z.string().trim().min(2, "Please enter your name").max(80, "Name is too long"),
    email: emailSchema,
    subject: z.enum(CONTACT_TOPICS, {
      message: "Please choose a valid topic",
    }),
    message: z
      .string()
      .trim()
      .min(10, "Please write at least 10 characters so we can help")
      .max(1500, "Message is too long (1500 characters max)"),
  })
  .strict();

/** Remove control characters and normalize newlines for safe storage/email. */
export function sanitizeContactText(value, { multiline = false } = {}) {
  const stripped = String(value ?? "")
    // Strip control characters (except newlines handled below).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n")
    // Store plain text only: remove HTML tags so messages are safe if ever
    // displayed in an admin UI or forwarded. Email HTML is escaped separately.
    .replace(/<\s*\/?\s*[a-zA-Z][^>]*>/g, "");
  return multiline ? stripped.replace(/\n{4,}/g, "\n\n\n").trim() : stripped.replace(/\s+/g, " ").trim();
}

/** Public contact endpoint mounted at /api/contact. */
export const contactRouter = Router();

contactRouter.post(
  "/",
  contactLimiter,
  asyncHandler(async (req, res) => {
    const input = validate(contactSchema, req.body, "Message");
    const clean = {
      name: sanitizeContactText(input.name),
      email: input.email,
      subject: input.subject,
      message: sanitizeContactText(input.message, { multiline: true }),
    };

    await req.db.collection("contactMessages").insertOne({
      ...clean,
      status: "received",
      createdAt: new Date(),
    });

    const delivered = await sendContactEmail({
      name: clean.name,
      email: clean.email,
      topic: clean.subject,
      message: clean.message,
    });

    res.status(201).json({
      success: true,
      data: { accepted: true, delivered },
    });
  }),
);

export default contactRouter;
