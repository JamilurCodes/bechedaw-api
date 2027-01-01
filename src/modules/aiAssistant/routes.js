import { Router } from "express";
import { z } from "zod";
import verifyToken, { optionalAuth } from "../../middleware/verifyToken.js";
import { aiLimiter } from "../../middleware/rateLimit.js";
import { asyncHandler } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { env } from "../../config/env.js";
import { isAbortError } from "../../lib/abort.js";
import { createRequestAbortSignal } from "../../lib/requestAbort.js";
import { chatWithAssistant, MAX_HISTORY_MESSAGES, MAX_MESSAGE_LENGTH } from "./service.js";

const chatSchema = z
  .object({
    message: z
      .string()
      .trim()
      .min(2, "Please type a short message")
      .max(MAX_MESSAGE_LENGTH, `Messages are limited to ${MAX_MESSAGE_LENGTH} characters`),
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().trim().max(400),
          })
          .strict(),
      )
      .max(MAX_HISTORY_MESSAGES)
      .optional()
      .default([]),
  })
  .strict();

/**
 * Mounted at /api/assistant. Gemini stays server-side; authentication follows
 * CHATBOT_REQUIRE_AUTH (default true).
 */
const router = Router();
router.use(env.chatbotRequireAuth ? verifyToken : optionalAuth, aiLimiter);

router.post(
  "/chat",
  asyncHandler(async (req, res) => {
    const requestAbort = createRequestAbortSignal(req, res);
    try {
      const input = validate(chatSchema, req.body, "Message");
      if (requestAbort.signal.aborted) return;
      const result = await chatWithAssistant(req.db, input, { signal: requestAbort.signal });
      if (requestAbort.signal.aborted || res.destroyed || res.writableEnded) return;
      res.json({ success: true, data: result });
    } catch (error) {
      if (requestAbort.signal.aborted || isAbortError(error)) return;
      throw error;
    } finally {
      requestAbort.cleanup();
    }
  }),
);

export default router;
