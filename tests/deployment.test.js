import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GridFSBucket, MongoClient, ObjectId } from "mongodb";

await import("dotenv/config");

const hasMongoUri = Boolean(process.env.MONGODB_URI);
const testDbName = "bechedaw_test";
const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const suffix = randomUUID().replace(/[^a-zA-Z0-9]/g, "").slice(0, 12);

process.env.NODE_ENV = "test";
process.env.MONGODB_DB_NAME = testDbName;
process.env.DB_NAME = testDbName;

function sanitize(text) {
  const uri = process.env.MONGODB_URI || "";
  return String(text || "")
    .split(uri)
    .join("[mongodb-uri]")
    .replace(/\/\/[^/\s]+@/g, "//[redacted]@");
}

function runNode(args, envOverrides, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      {
        cwd: apiRoot,
        env: { ...process.env, ...envOverrides },
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    ended: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk = "") {
      this.body = String(chunk);
      this.ended = true;
    },
  };
}

const indexReport = { created: [{ name: "test_index", existed: false }], skipped: [] };

function silentLogger(errors = []) {
  return {
    log() {},
    warn() {},
    error(message) {
      errors.push(String(message));
    },
  };
}

test("MongoDB GridFS private storage saves, reads, exposes metadata and removes files", { skip: !hasMongoUri }, async () => {
  const dbModuleUrl = pathToFileURL(path.join(apiRoot, "src/config/db.js")).href;
  const storageModuleUrl = pathToFileURL(path.join(apiRoot, "src/services/privateStorage.js")).href;
  const pdfContent = `%PDF-1.4\n% GridFS test ${suffix}\n%%EOF\n`;
  const script = `
import { connectToDatabase, closeDatabase, getDatabase } from ${JSON.stringify(dbModuleUrl)};
import { privateStorage } from ${JSON.stringify(storageModuleUrl)};

const expected = Buffer.from(${JSON.stringify(pdfContent)});
let key = null;
try {
  const db = await connectToDatabase();
  if (getDatabase() !== db) throw new Error("Shared database helper was not initialized");
  if (privateStorage.driver !== "mongodb") throw new Error("Unexpected storage driver: " + privateStorage.driver);

  key = await privateStorage.save(expected, "pdf");
  const files = await db.collection("privateUploadFiles.files").find({ filename: key }).toArray();
  if (files.length !== 1) throw new Error("Expected one GridFS metadata document, found " + files.length);
  const file = files[0];
  if (file.filename !== key) throw new Error("GridFS filename mismatch");
  if (file.length !== expected.length) throw new Error("GridFS length mismatch");
  if (file.metadata?.extension !== "pdf") throw new Error("GridFS metadata extension mismatch");

  const read = await privateStorage.readFile(key);
  if (!read.equals(expected)) throw new Error("Stored content mismatch");

  const stream = await privateStorage.createReadStream(key);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  if (!Buffer.concat(chunks).equals(expected)) throw new Error("Streamed content mismatch");

  await privateStorage.remove(key);
  const remainingFiles = await db.collection("privateUploadFiles.files").countDocuments({ filename: key });
  const remainingChunks = await db.collection("privateUploadFiles.chunks").countDocuments({ files_id: file._id });
  if (remainingFiles || remainingChunks) throw new Error("GridFS delete left files or chunks behind");

  let readFailed = false;
  try {
    await privateStorage.readFile(key);
  } catch {
    readFailed = true;
  }
  if (!readFailed) throw new Error("Removed file is still readable");

  let streamFailed = false;
  try {
    await privateStorage.createReadStream(key);
  } catch {
    streamFailed = true;
  }
  if (!streamFailed) throw new Error("Removed file is still streamable");

  key = null;
  console.log(JSON.stringify({ ok: true }));
} catch (error) {
  if (key) {
    try {
      await privateStorage.remove(key);
    } catch {
      // best-effort cleanup
    }
  }
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
`;

  const result = await runNode(["--input-type=module", "-e", script], {
    NODE_ENV: "test",
    MONGODB_DB_NAME: testDbName,
    DB_NAME: testDbName,
    PRIVATE_STORAGE_DRIVER: "mongodb",
  });
  assert.equal(
    result.error,
    null,
    `GridFS child failed (exit ${result.error?.code}): ${sanitize(result.stderr || result.stdout)}`,
  );
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  const payload = JSON.parse(lines.at(-1));
  assert.equal(payload.ok, true);
});

test("Vercel serverless initialization is shared, blocks Express until ready and retries failures", async (t) => {
  const { createServerlessHandler } = await import("../api/index.js");

  await t.test("concurrent requests await one initialization and Express waits for indexes", async () => {
    const gate = deferred();
    let connectCalls = 0;
    let ensureCalls = 0;
    let appCalls = 0;
    const handler = createServerlessHandler({
      app: (_req, res) => {
        appCalls += 1;
        res.statusCode = 200;
        res.end("ok");
      },
      connect: async () => {
        connectCalls += 1;
        return { fake: true };
      },
      ensure: async (db) => {
        ensureCalls += 1;
        assert.equal(db.fake, true);
        return gate.promise;
      },
      logger: silentLogger(),
    });

    const firstRes = mockResponse();
    const secondRes = mockResponse();
    const first = handler({ url: "/api/listings?page=1" }, firstRes);
    const second = handler({ url: "/api/listings?page=2" }, secondRes);
    await flush();

    assert.equal(connectCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.equal(appCalls, 0);

    gate.resolve(indexReport);
    await Promise.all([first, second]);
    assert.equal(appCalls, 2);
    assert.equal(firstRes.statusCode, 200);
    assert.equal(secondRes.statusCode, 200);

    const thirdRes = mockResponse();
    await handler({ url: "/api/categories" }, thirdRes);
    assert.equal(connectCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.equal(appCalls, 3);
  });

  await t.test("liveness health check does not trigger database initialization", async () => {
    let connectCalls = 0;
    let ensureCalls = 0;
    let appCalls = 0;
    const handler = createServerlessHandler({
      app: (_req, res) => {
        appCalls += 1;
        res.statusCode = 200;
        res.end("healthy");
      },
      connect: async () => {
        connectCalls += 1;
        return {};
      },
      ensure: async () => {
        ensureCalls += 1;
        return indexReport;
      },
      logger: silentLogger(),
    });

    const res = mockResponse();
    await handler({ url: "/api/health" }, res);
    assert.equal(connectCalls, 0);
    assert.equal(ensureCalls, 0);
    assert.equal(appCalls, 1);
    assert.equal(res.statusCode, 200);
  });

  await t.test("failed initialization returns 503, does not call Express and allows a retry", async () => {
    const errors = [];
    let connectCalls = 0;
    let ensureCalls = 0;
    let appCalls = 0;
    const handler = createServerlessHandler({
      app: (_req, res) => {
        appCalls += 1;
        res.statusCode = 200;
        res.end("ok");
      },
      connect: async () => {
        connectCalls += 1;
        return { fake: true };
      },
      ensure: async () => {
        ensureCalls += 1;
        if (ensureCalls === 1) throw new Error("index build failed");
        return indexReport;
      },
      logger: silentLogger(errors),
    });

    const failedRes = mockResponse();
    await handler({ url: "/api/listings" }, failedRes);
    assert.equal(failedRes.statusCode, 503);
    assert.equal(JSON.parse(failedRes.body).error.code, "DATABASE_UNAVAILABLE");
    assert.equal(appCalls, 0);
    assert.equal(connectCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.ok(errors.some((message) => message.includes("index build failed")));

    const retryRes = mockResponse();
    await handler({ url: "/api/listings" }, retryRes);
    assert.equal(retryRes.statusCode, 200);
    assert.equal(appCalls, 1);
    assert.equal(connectCalls, 2);
    assert.equal(ensureCalls, 2);
  });
});

async function withTestDb(fn) {
  assert.equal(testDbName, "bechedaw_test");
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 12000 });
  await client.connect();
  try {
    return await fn(client.db(testDbName));
  } finally {
    await client.close().catch(() => {});
  }
}

async function snapshotGridFileIds(db) {
  const files = await db.collection("privateUploadFiles.files").find({}, { projection: { _id: 1 } }).toArray();
  return files.map((file) => file._id);
}

async function cleanupSeedTestData(db, emails = [], preservedFileIds = null) {
  const users = emails.length
    ? await db.collection("users").find({ email: { $in: emails } }, { projection: { _id: 1 } }).toArray()
    : [];
  const ownerIds = users.map((user) => String(user._id));
  const uploadFilter = ownerIds.length
    ? { $or: [{ seedKey: /^seed:/ }, { ownerId: { $in: ownerIds } }] }
    : { seedKey: /^seed:/ };
  const uploads = await db.collection("privateUploads").find(uploadFilter).toArray();
  const storageKeys = uploads.map((upload) => upload.storageKey).filter(Boolean);
  const bucket = new GridFSBucket(db, { bucketName: "privateUploadFiles" });

  if (storageKeys.length) {
    const files = await db.collection("privateUploadFiles.files").find({ filename: { $in: storageKeys } }).toArray();
    for (const file of files) {
      try {
        await bucket.delete(file._id);
      } catch {
        // best-effort cleanup
      }
    }
  }
  if (preservedFileIds) {
    const newFiles = await db
      .collection("privateUploadFiles.files")
      .find({ _id: { $nin: preservedFileIds } })
      .toArray();
    for (const file of newFiles) {
      try {
        await bucket.delete(file._id);
      } catch {
        // best-effort cleanup
      }
    }
  }

  const seedKey = /^seed:/;
  for (const [collection, filter] of [
    ["privateUploads", uploadFilter],
    ["categories", { seedKey }],
    ["listings", { seedKey }],
    ["orders", { seedKey }],
    ["payments", { seedKey }],
    ["reviews", { seedKey }],
    ["sellerApplications", { seedKey }],
    ["notifications", { "relatedIds.seedKey": seedKey }],
  ]) {
    await db.collection(collection).deleteMany(filter);
  }
  if (emails.length) await db.collection("users").deleteMany({ email: { $in: emails } });
}

function seedTestEmails() {
  return {
    admin: `seed-admin-${suffix}@test.invalid`,
    buyer: `seed-buyer-${suffix}@test.invalid`,
    seller: `seed-seller-${suffix}@test.invalid`,
    pending: `seed-pending-${suffix}@test.invalid`,
  };
}

async function insertSeedUsers(db, emails, { adminSeedKey = "seed:user:admin" } = {}) {
  const now = new Date();
  const base = {
    name: "Seed Test Account",
    role: "user",
    sellerStatus: null,
    isBanned: false,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  };
  await db.collection("users").insertMany([
    { ...base, _id: new ObjectId(), email: emails.admin, role: "admin", seedKey: adminSeedKey },
    { ...base, _id: new ObjectId(), email: emails.buyer, seedKey: "seed:user:buyer" },
    { ...base, _id: new ObjectId(), email: emails.seller, role: "seller", sellerStatus: "approved", seedKey: "seed:user:seller" },
    { ...base, _id: new ObjectId(), email: emails.pending, role: "seller", sellerStatus: "pending", seedKey: "seed:user:pending" },
  ]);
}

function seedEnv(emails) {
  const password = `SeedTest-${suffix}-A1!`;
  return {
    NODE_ENV: "development",
    MONGODB_DB_NAME: testDbName,
    DB_NAME: testDbName,
    PRIVATE_STORAGE_DRIVER: "mongodb",
    CLIENT_URL: "http://127.0.0.1:9",
    BETTER_AUTH_URL: "http://127.0.0.1:9",
    CORS_ORIGINS: "http://127.0.0.1:9",
    STRIPE_CURRENCY: "bdt",
    SEED_ADMIN_EMAIL: emails.admin,
    SEED_ADMIN_PASSWORD: password,
    SEED_BUYER_EMAIL: emails.buyer,
    SEED_BUYER_PASSWORD: password,
    SEED_SELLER_EMAIL: emails.seller,
    SEED_SELLER_PASSWORD: password,
    SEED_PENDING_EMAIL: emails.pending,
    SEED_PENDING_PASSWORD: password,
  };
}

test("seed lifecycle uses the shared DB connection, GridFS storage and closes cleanly", { skip: !hasMongoUri }, async () => {
  const emails = seedTestEmails();
  const values = Object.values(emails);

  await withTestDb(async (db) => {
    await cleanupSeedTestData(db);
    const preservedFileIds = await snapshotGridFileIds(db);
    await insertSeedUsers(db, emails);

    let result;
    try {
      // Confirm the local credentials file is not written by this test.
      const beforeCredentials = await fs
        .readFile(path.join(apiRoot, ".seed-credentials.json"), "utf8")
        .catch(() => null);
      result = await runNode(["scripts/seed.js"], seedEnv(emails), 180000);
      assert.equal(
        result.error,
        null,
        `seed failed (exit ${result.error?.code}): ${sanitize(result.stderr || result.stdout)}`,
      );
      assert.match(result.stdout, /\[seed\] Done\./);
      const afterCredentials = await fs
        .readFile(path.join(apiRoot, ".seed-credentials.json"), "utf8")
        .catch(() => null);
      assert.equal(afterCredentials, beforeCredentials);

      const pendingUser = await db.collection("users").findOne({ email: emails.pending });
      assert.ok(pendingUser);
      assert.equal(pendingUser.role, "seller");
      assert.equal(pendingUser.sellerStatus, "pending");

      const upload = await db.collection("privateUploads").findOne({
        ownerId: String(pendingUser._id),
        purpose: "seller-document",
        seedKey: "seed:document:pending",
      });
      assert.ok(upload);
      assert.ok(upload.storageKey);

      const gridFile = await db.collection("privateUploadFiles.files").findOne({ filename: upload.storageKey });
      assert.ok(gridFile);
      assert.equal(gridFile.metadata?.extension, "pdf");
      assert.ok(gridFile.length > 0);

      const bucket = new GridFSBucket(db, { bucketName: "privateUploadFiles" });
      const content = await new Promise((resolve, reject) => {
        const chunks = [];
        const stream = bucket.openDownloadStream(gridFile._id);
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(Buffer.concat(chunks)));
      });
      assert.match(content.toString("utf8"), /^%PDF-1\.4/);

      const application = await db.collection("sellerApplications").findOne({
        userId: String(pendingUser._id),
        seedKey: "seed:application:pending",
      });
      assert.ok(application);
    } finally {
      await cleanupSeedTestData(db, values, preservedFileIds);
    }

    assert.equal(await db.collection("privateUploads").countDocuments({ seedKey: /^seed:/ }), 0);
    assert.equal(await db.collection("listings").countDocuments({ seedKey: /^seed:/ }), 0);
    assert.equal(await db.collection("users").countDocuments({ email: { $in: values } }), 0);
    assert.equal(
      await db.collection("privateUploadFiles.files").countDocuments({ _id: { $nin: preservedFileIds } }),
      0,
    );
  });
});

test("seed failure closes the shared database connection and can be rerun cleanly", { skip: !hasMongoUri }, async () => {
  const emails = seedTestEmails();

  await withTestDb(async (db) => {
    await cleanupSeedTestData(db);
    const preservedFileIds = await snapshotGridFileIds(db);
    // Wrong seedKey forces fail() after the seed has connected to MongoDB.
    await insertSeedUsers(db, emails, { adminSeedKey: "seed:user:not-admin" });

    try {
      const result = await runNode(["scripts/seed.js"], seedEnv(emails), 30000);
      assert.ok(result.error, "seed should fail for a non-seed account");
      assert.equal(result.error.killed, false, "seed process hung instead of closing its DB connection");
      assert.equal(result.error.code, 1);
      assert.match(sanitize(result.stderr), /already used by a non-seed account/);
      assert.equal(await db.collection("listings").countDocuments({ seedKey: /^seed:/ }), 0);
      assert.equal(await db.collection("privateUploads").countDocuments({ seedKey: /^seed:/ }), 0);
    } finally {
      await cleanupSeedTestData(db, Object.values(emails), preservedFileIds);
    }

    assert.equal(await db.collection("users").countDocuments({ email: { $in: Object.values(emails) } }), 0);
    assert.equal(
      await db.collection("privateUploadFiles.files").countDocuments({ _id: { $nin: preservedFileIds } }),
      0,
    );
  });
});
