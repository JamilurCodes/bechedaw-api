import "dotenv/config";

const stripTrailingSlash = (value) => String(value || "").replace(/\/+$/, "");

const clientUrl = stripTrailingSlash(
  process.env.CLIENT_URL || process.env.BETTER_AUTH_URL || "http://localhost:3000",
);

const corsOrigins = (
  process.env.CORS_ORIGINS || process.env.CLIENT_URL || "http://localhost:3000"
)
  .split(",")
  .map((origin) => stripTrailingSlash(origin.trim()))
  .filter(Boolean);

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  isProduction: process.env.NODE_ENV === "production",
  port: Number(process.env.PORT) || 8000,
  clientUrl,
  corsOrigins,
  betterAuthUrl: stripTrailingSlash(
    process.env.BETTER_AUTH_URL || clientUrl,
  ),
  jwtAudience: process.env.JWT_AUDIENCE || "bechedaw-api",
  platformCurrency: (
    process.env.STRIPE_CURRENCY ||
    process.env.PLATFORM_CURRENCY ||
    "BDT"
  ).toUpperCase(),
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
  chatbotRequireAuth:
    String(process.env.CHATBOT_REQUIRE_AUTH || "true").toLowerCase() !== "false",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
  privateUploadDir: process.env.PRIVATE_UPLOAD_DIR || "",
  privateStorageDriver: String(
    process.env.PRIVATE_STORAGE_DRIVER || (process.env.VERCEL ? "mongodb" : "local"),
  )
    .trim()
    .toLowerCase(),
  contactToEmail: process.env.CONTACT_TO_EMAIL || process.env.EMAIL_FROM || "support@bechedaw.com",
  smtp: {
    host: process.env.SMTP_HOST || "",
    port: Number(process.env.SMTP_PORT) || 587,
    secure: String(process.env.SMTP_SECURE || "").toLowerCase() === "true",
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    from: process.env.EMAIL_FROM || "",
  },
};

export function getJwksUrl() {
  return new URL("/api/auth/jwks", env.betterAuthUrl).href;
}
