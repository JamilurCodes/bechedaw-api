import { rateLimit } from "express-rate-limit";
import { env } from "../config/env.js";

const disabled = () => env.nodeEnv === "test";

function limiter({ windowMs, limit, message }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: disabled,
    message: {
      success: false,
      error: { code: "RATE_LIMITED", message },
    },
  });
}

export const generalLimiter = limiter({
  windowMs: 60 * 1000,
  limit: 600,
  message: "Too many requests. Please slow down and try again shortly.",
});

export const paymentLimiter = limiter({
  windowMs: 10 * 60 * 1000,
  limit: 40,
  message: "Too many payment attempts. Please wait a few minutes and try again.",
});

export const aiLimiter = limiter({
  windowMs: 5 * 60 * 1000,
  limit: 25,
  message: "Bechedaw Assistant is busy. Please wait a moment and try again.",
});

export const uploadLimiter = limiter({
  windowMs: 10 * 60 * 1000,
  limit: 40,
  message: "Too many uploads. Please wait a few minutes and try again.",
});

export const writeLimiter = limiter({
  windowMs: 60 * 1000,
  limit: 120,
  message: "Too many requests. Please slow down and try again shortly.",
});

export const contactLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: "Too many contact messages. Please wait a few minutes and try again.",
});
