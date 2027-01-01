import "dotenv/config";

const stripTrailingSlash = (value) => String(value || "").replace(/\/+$/, "");

function mongoHostnames(uri) {
  const match = /^mongodb(?:\+srv)?:\/\/([^/?#]+)/.exec(String(uri || "").trim());
  if (!match) return null;
  let authority = match[1];
  const atIndex = authority.lastIndexOf("@");
  if (atIndex >= 0) authority = authority.slice(atIndex + 1);
  const hosts = authority.split(",").map((host) => host.trim()).filter(Boolean);
  if (!hosts.length) return null;
  const hostnames = [];
  for (const host of hosts) {
    if (/\s/.test(host)) return null;
    let hostname = host;
    if (hostname.startsWith("[")) {
      const end = hostname.indexOf("]");
      if (end < 0) return null;
      hostname = hostname.slice(1, end);
    } else {
      const colon = hostname.indexOf(":");
      if (colon >= 0) hostname = hostname.slice(0, colon);
    }
    if (!hostname) return null;
    hostnames.push(hostname.toLowerCase());
  }
  return hostnames;
}

export function productionEnvironmentErrors(source = process.env) {
  if (source.NODE_ENV !== "production") return [];

  const errors = [];
  const required = [
    "MONGODB_URI",
    "BETTER_AUTH_URL",
    "CLIENT_URL",
    "CORS_ORIGINS",
    "JWT_AUDIENCE",
  ];
  for (const name of required) {
    if (!String(source[name] || "").trim()) errors.push(`${name} is required`);
  }
  if (!String(source.MONGODB_DB_NAME || source.DB_NAME || "").trim()) {
    errors.push("MONGODB_DB_NAME (or DB_NAME) is required");
  }

  const secureOrigin = (name, value) => {
    if (!value) return null;
    try {
      const url = new URL(value);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash ||
        ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
      ) {
        errors.push(`${name} must be a public HTTPS origin`);
        return null;
      }
      return url.origin;
    } catch {
      errors.push(`${name} must be a valid HTTPS origin`);
      return null;
    }
  };

  const authOrigin = secureOrigin("BETTER_AUTH_URL", String(source.BETTER_AUTH_URL || "").trim());
  const clientOrigin = secureOrigin("CLIENT_URL", String(source.CLIENT_URL || "").trim());
  if (authOrigin && clientOrigin && authOrigin !== clientOrigin) {
    errors.push("BETTER_AUTH_URL and CLIENT_URL must match");
  }

  const configuredOrigins = String(source.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const allowedOrigins = configuredOrigins.map((origin, index) =>
    secureOrigin(`CORS_ORIGINS entry ${index + 1}`, origin),
  );
  if (configuredOrigins.length === 0) errors.push("CORS_ORIGINS must contain at least one origin");
  if (clientOrigin && !allowedOrigins.includes(clientOrigin)) {
    errors.push("CORS_ORIGINS must include CLIENT_URL");
  }

  const mongoUri = String(source.MONGODB_URI || "").trim();
  if (mongoUri) {
    const hostnames = mongoHostnames(mongoUri);
    if (!hostnames) {
      errors.push("MONGODB_URI must be a valid MongoDB connection string");
    } else if (hostnames.some((hostname) => ["localhost", "127.0.0.1", "::1"].includes(hostname))) {
      errors.push("MONGODB_URI must target a non-local MongoDB deployment");
    }
  }

  return errors;
}

const productionErrors = productionEnvironmentErrors();
if (productionErrors.length) {
  throw new Error(`Invalid production environment: ${productionErrors.join("; ")}`);
}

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
