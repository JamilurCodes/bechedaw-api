import express from "express";
import cors from "cors";
import { env } from "./config/env.js";
import { pingDatabase } from "./config/db.js";
import databaseMiddleware from "./middleware/databaseMiddleware.js";
import { generalLimiter } from "./middleware/rateLimit.js";
import { errorHandler, notFoundHandler } from "./lib/errors.js";
import { contactRouter } from "./modules/contact/routes.js";
import { stripeWebhookHandler } from "./modules/payments/controller.js";

import usersRouter from "./modules/users/controller.js";
import wishlistRouter from "./modules/wishlist/routes.js";
import notificationsRouter from "./modules/notifications/routes.js";
import uploadsRouter from "./modules/uploads/routes.js";
import assistantRouter from "./modules/aiAssistant/routes.js";
import dashboardRouter from "./modules/dashboard/routes.js";
import { publicCategoriesRouter } from "./modules/categories/routes.js";
import { publicListingsRouter, sellerListingsRouter } from "./modules/listings/routes.js";
import { sellerApplicationsRouter } from "./modules/sellerApplications/routes.js";
import {
  ordersRouter,
  paymentsRouter,
  sellerSalesRouter,
} from "./modules/payments/routes.js";
import { reviewsRouter } from "./modules/reviews/routes.js";
import { adminRouter } from "./modules/admin/index.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  // Explicit CORS allowlist (only configured origins, credentials allowed).
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true); // same-origin / curl / server-to-server
        if (env.corsOrigins.includes(origin.replace(/\/+$/, ""))) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      maxAge: 600,
    }),
  );

  // Security headers for JSON and private download responses.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (env.isProduction) {
      res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    }
    next();
  });

  // Informational landing for the API origin (no database required).
  app.get("/", (_req, res) => {
    res.json({
      success: true,
      data: {
        service: "bechedaw-api",
        status: "ok",
        health: "/api/health",
        readiness: "/api/health/ready",
      },
    });
  });

  // Optional Stripe webhook must receive the exact raw request body for
  // signature verification, so it is mounted BEFORE the JSON body parsers.
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "application/json", limit: "1mb" }),
    databaseMiddleware,
    stripeWebhookHandler,
  );

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "1mb" }));

  // Health checks do not require the database.
  app.get("/api/health", (_req, res) => {
    res.json({ success: true, data: { status: "ok", service: "bechedaw-api", time: new Date().toISOString() } });
  });
  app.get("/api/health/ready", async (_req, res) => {
    const dbOk = await pingDatabase();
    res.status(dbOk ? 200 : 503).json({
      success: dbOk,
      data: { status: dbOk ? "ready" : "not-ready", database: dbOk ? "connected" : "disconnected" },
    });
  });

  // Every API route below needs a live database connection.
  app.use("/api", generalLimiter, databaseMiddleware);

  app.use("/api/users", usersRouter);
  app.use("/api/wishlist", wishlistRouter);
  app.use("/api/notifications", notificationsRouter);
  app.use("/api/uploads", uploadsRouter);
  app.use("/api/assistant", assistantRouter);
  app.use("/api/dashboard", dashboardRouter);
  app.use("/api/categories", publicCategoriesRouter);
  app.use("/api/listings", publicListingsRouter);
  app.use("/api/seller/listings", sellerListingsRouter);
  app.use("/api/seller/sales", sellerSalesRouter);
  app.use("/api/seller-applications", sellerApplicationsRouter);
  app.use("/api/orders", ordersRouter);
  app.use("/api/payments", paymentsRouter);
  app.use("/api/reviews", reviewsRouter);
  app.use("/api/contact", contactRouter);
  app.use("/api/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = createApp();
export default app;
