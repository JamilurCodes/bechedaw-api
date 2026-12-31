import { env } from "../config/env.js";
import { badRequest } from "./errors.js";

const decimalsCache = new Map();

/** Currency-aware number of decimal digits (e.g. BDT=2, JPY=0). */
export function currencyDecimals(currency) {
  const code = String(currency || "").toUpperCase();
  if (decimalsCache.has(code)) return decimalsCache.get(code);
  let decimals = 2;
  try {
    decimals = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
    }).resolvedOptions().maximumFractionDigits;
  } catch {
    decimals = 2;
  }
  decimalsCache.set(code, decimals);
  return decimals;
}

export function isSupportedCurrency(currency) {
  try {
    new Intl.NumberFormat("en-US", { style: "currency", currency }).format(1);
    return true;
  } catch {
    return false;
  }
}

export function platformCurrency() {
  return env.platformCurrency;
}

/**
 * Convert a major-unit amount (e.g. 1250.50 BDT) into integer minor units (125050).
 * Rejects sub-unit precision instead of silently rounding money.
 */
export function toMinorUnits(amount, currency = env.platformCurrency) {
  const code = String(currency || "").toUpperCase();
  const factor = 10 ** currencyDecimals(code);
  let numeric;
  if (typeof amount === "string") {
    const trimmed = amount.trim();
    if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
      throw badRequest("Price must be a positive number", "INVALID_AMOUNT");
    }
    numeric = Number(trimmed);
  } else {
    numeric = amount;
  }
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric <= 0) {
    throw badRequest("Amount must be greater than zero", "INVALID_AMOUNT");
  }
  const scaled = numeric * factor;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw badRequest(
      `Amount supports at most ${currencyDecimals(code)} decimal place(s) for ${code}`,
      "INVALID_AMOUNT",
    );
  }
  if (!Number.isSafeInteger(rounded) || rounded <= 0) {
    throw badRequest("Amount is out of range", "INVALID_AMOUNT");
  }
  return rounded;
}

/** Convert integer minor units back to a major-unit number for display/serialization. */
export function fromMinorUnits(minor, currency = env.platformCurrency) {
  const factor = 10 ** currencyDecimals(currency);
  return Math.round(Number(minor || 0)) / factor;
}

/** Ensure the client-supplied currency (if any) matches the platform currency. */
export function assertPlatformCurrency(currency) {
  const code = platformCurrency();
  if (currency !== undefined && currency !== null && currency !== "") {
    if (String(currency).toUpperCase() !== code) {
      throw badRequest(`All listings must use the platform currency (${code})`, "INVALID_CURRENCY");
    }
  }
  return code;
}
