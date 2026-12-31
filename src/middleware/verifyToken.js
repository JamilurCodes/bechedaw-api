import { createRemoteJWKSet, jwtVerify } from "jose";
import { env, getJwksUrl } from "../config/env.js";
import { getDatabase } from "../config/db.js";
import { tryObjectId } from "../lib/ids.js";
import { ROLES } from "../lib/constants.js";

const ALLOWED_ALGORITHMS = ["EdDSA", "ES256", "ES384", "ES512", "RS256", "PS256"];

let jwks;
let jwksUrl;

function getJwks() {
  const url = getJwksUrl();
  if (!jwks || jwksUrl !== url) {
    jwksUrl = url;
    jwks = createRemoteJWKSet(new URL(url), {
      cooldownDuration: 5000,
      cacheMaxAge: 10 * 60 * 1000,
    });
  }
  return jwks;
}

/** Normalize a Better Auth user document into the `req.user` shape. */
export function normalizeAuthUser(user) {
  return {
    id: String(user._id),
    name: user.name || "",
    email: user.email || "",
    emailVerified: Boolean(user.emailVerified),
    image: user.image || null,
    role: ROLES.includes(user.role) ? user.role : "user",
    sellerStatus: user.sellerStatus || null,
    isBanned: Boolean(user.isBanned),
    phone: user.phone || "",
    address: user.address || "",
    businessName: user.businessName || "",
    businessDescription: user.businessDescription || "",
    createdAt: user.createdAt || null,
  };
}

function extractBearer(header) {
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Authenticate an Express request from a Better Auth-issued JWT.
 *
 * 1. Verify signature/issuer/audience/expiry against the Better Auth JWKS with jose.
 * 2. Load the *current* user document from MongoDB by the verified subject.
 *    (Never authorize from token claims alone — a revoked role must take effect immediately.)
 * 3. Reject missing/deleted (401) and banned (403) accounts.
 */
export default async function verifyToken(req, res, next) {
  const token = extractBearer(req.headers.authorization);
  if (!token) {
    return res.status(401).json({
      success: false,
      error: { code: "UNAUTHORIZED", message: "Authentication required" },
    });
  }

  let payload;
  try {
    const verify = () =>
      jwtVerify(token, getJwks(), {
        issuer: env.betterAuthUrl,
        audience: env.jwtAudience,
        algorithms: ALLOWED_ALGORITHMS,
        clockTolerance: 5,
      });
    try {
      ({ payload } = await verify());
    } catch (error) {
      // Key rotation: an unknown `kid` should trigger a fresh JWKS fetch once.
      if (error?.code === "ERR_JWKS_NO_MATCHING_KEY") {
        jwks = undefined;
        ({ payload } = await verify());
      } else {
        throw error;
      }
    }
  } catch (error) {
    console.warn(`[auth] rejected token: ${error?.code || error?.message || "invalid"}`);
    return res.status(401).json({
      success: false,
      error: { code: "UNAUTHORIZED", message: "Invalid or expired session token" },
    });
  }

  const subject = payload?.sub;
  const userObjectId = tryObjectId(subject);
  if (!subject || !userObjectId) {
    return res.status(401).json({
      success: false,
      error: { code: "UNAUTHORIZED", message: "Invalid session subject" },
    });
  }

  try {
    const db = req.db || getDatabase();
    const user = await db.collection("users").findOne({ _id: userObjectId });
    if (!user) {
      return res.status(401).json({
        success: false,
        error: { code: "UNAUTHORIZED", message: "Account no longer exists" },
      });
    }
    if (user.isBanned) {
      return res.status(403).json({
        success: false,
        error: { code: "ACCOUNT_BANNED", message: "Your account has been suspended. Contact support." },
      });
    }
    req.user = normalizeAuthUser(user);
    req.userDoc = user;
    req.auth = { subject, payload };
    return next();
  } catch (error) {
    return next(error);
  }
}

/** Authenticate when a bearer token is present, otherwise continue as a guest. */
export async function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return verifyToken(req, res, (error) => {
    if (error) return next(error);
    // A malformed/expired optional token should not break public browsing.
    if (res.headersSent) return;
    return next();
  });
}
