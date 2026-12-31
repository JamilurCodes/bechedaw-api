import { createApp } from "./src/app.js";
import { env } from "./src/config/env.js";
import { closeDatabase, connectToDatabase } from "./src/config/db.js";
import { ensureIndexes } from "./src/config/indexes.js";

const app = createApp();

async function start() {
  const db = await connectToDatabase();
  if (env.nodeEnv !== "test") {
    const report = await ensureIndexes(db);
    console.log(
      `[indexes] ${report.created.length} ready (${report.created.filter((i) => !i.existed).length} new), ${report.skipped.length} skipped`,
    );
    if (report.skipped.length) {
      for (const s of report.skipped) console.warn(`[indexes] skipped ${s.name}: ${s.reason}`);
    }
  }

  const server = app.listen(env.port, () => {
    console.log(`Bechedaw API listening on http://localhost:${env.port} (${env.nodeEnv})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] ${signal} received, shutting down...`);
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch((error) => {
  console.error(`[server] failed to start: ${error?.message || error}`);
  process.exit(1);
});
