import "dotenv/config";
import { closeDatabase, connectToDatabase } from "../src/config/db.js";
import { ensureIndexes } from "../src/config/indexes.js";

async function main() {
  const db = await connectToDatabase();
  const report = await ensureIndexes(db);
  const created = report.created.filter((i) => !i.existed).length;
  console.log(
    `Indexes ready: ${report.created.length} present, ${created} newly created, ${report.skipped.length} skipped.`,
  );
  if (report.skipped.length) {
    for (const item of report.skipped) {
      console.error(`  - ${item.name}: ${item.reason}`);
    }
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(`ensureIndexes failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
