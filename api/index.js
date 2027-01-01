import { createApp } from "../src/app.js";
import { connectToDatabase } from "../src/config/db.js";
import { ensureIndexes } from "../src/config/indexes.js";

export function createServerlessHandler({
  app = createApp(),
  connect = connectToDatabase,
  ensure = ensureIndexes,
  logger = console,
} = {}) {
  let initializationPromise = null;

  function initialize() {
    if (!initializationPromise) {
      initializationPromise = (async () => {
        const db = await connect();
        const report = await ensure(db);
        const created = report?.created ?? [];
        const skipped = report?.skipped ?? [];
        logger.log(
          `[indexes] ${created.length} ready (${created.filter((i) => !i.existed).length} new), ${skipped.length} skipped`,
        );
        if (skipped.length) {
          for (const s of skipped) logger.warn(`[indexes] skipped ${s.name}: ${s.reason}`);
        }
        return db;
      })().catch((error) => {
        // Allow a later request to retry after a failed connection or index build.
        initializationPromise = null;
        throw error;
      });
    }
    return initializationPromise;
  }

  return async function handler(req, res) {
    const pathname = String(req.url || "").split("?")[0];
    const livenessOnly = pathname === "/" || pathname === "/api/health";

    if (!livenessOnly) {
      try {
        await initialize();
      } catch (error) {
        logger.error(`[serverless] database unavailable: ${error?.message || error}`);
        if (pathname === "/api/health/ready") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              success: false,
              data: { status: "not-ready", database: "disconnected" },
            }),
          );
          return;
        }
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            success: false,
            error: { code: "DATABASE_UNAVAILABLE", message: "Database is unavailable" },
          }),
        );
        return;
      }
    }

    return app(req, res);
  };
}

export default createServerlessHandler();
