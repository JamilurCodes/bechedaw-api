import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GridFSBucket } from "mongodb";
import { env } from "../config/env.js";
import { getDatabase } from "../config/db.js";

/**
 * Private document storage adapter.
 *
 * - `local` (development/default outside Vercel): local disk OUTSIDE the public
 *   web root (`api/uploads/private`, git-ignored), or `PRIVATE_UPLOAD_DIR`.
 * - `mongodb` (production/Vercel): durable private storage in MongoDB GridFS
 *   (`privateUploadFiles` bucket), so seller verification documents survive
 *   serverless invocations and cold starts. Files are only ever readable
 *   through the authenticated admin download endpoint.
 */

const DEFAULT_DIR = fileURLToPath(new URL("../../uploads/private/", import.meta.url));
const STORAGE_KEY_RE = /^[a-f0-9-]{36}\.[a-z0-9]{1,8}$/;
const GRIDFS_BUCKET = "privateUploadFiles";

function assertKey(storageKey) {
  if (typeof storageKey !== "string" || !STORAGE_KEY_RE.test(storageKey)) {
    throw new Error("Invalid private storage key");
  }
}

/* ------------------------------- Local -------------------------------- */

function baseDir() {
  return env.privateUploadDir ? path.resolve(env.privateUploadDir) : DEFAULT_DIR;
}

function resolveKey(storageKey) {
  assertKey(storageKey);
  const full = path.resolve(baseDir(), storageKey);
  if (!full.startsWith(path.resolve(baseDir()) + path.sep)) {
    throw new Error("Invalid private storage path");
  }
  return full;
}

const localDriver = {
  driver: "local",
  async save(buffer, extension) {
    const dir = baseDir();
    await fs.mkdir(dir, { recursive: true });
    const key = `${randomUUID()}.${extension}`;
    const full = resolveKey(key);
    await fs.writeFile(full, buffer, { mode: 0o600, flag: "wx" });
    return key;
  },
  async createReadStream(storageKey) {
    const full = resolveKey(storageKey);
    await fs.access(full);
    return fs.createReadStream(full);
  },
  async readFile(storageKey) {
    return fs.readFile(resolveKey(storageKey));
  },
  async remove(storageKey) {
    try {
      await fs.unlink(resolveKey(storageKey));
    } catch {
      // best-effort cleanup
    }
  },
  baseDir,
};

/* ------------------------------ MongoDB ------------------------------- */

function gridFsBucket() {
  return new GridFSBucket(getDatabase(), { bucketName: GRIDFS_BUCKET });
}

async function findGridFile(bucket, storageKey) {
  const files = await bucket.find({ filename: storageKey }).limit(1).toArray();
  return files[0] || null;
}

const mongoDriver = {
  driver: "mongodb",
  async save(buffer, extension) {
    const key = `${randomUUID()}.${extension}`;
    const bucket = gridFsBucket();
    await new Promise((resolve, reject) => {
      const upload = bucket.openUploadStream(key, {
        metadata: { createdAt: new Date(), extension },
      });
      upload.on("error", reject);
      upload.on("finish", resolve);
      upload.end(buffer);
    });
    return key;
  },
  async createReadStream(storageKey) {
    assertKey(storageKey);
    const bucket = gridFsBucket();
    const file = await findGridFile(bucket, storageKey);
    if (!file) throw new Error("Private document file not found");
    return bucket.openDownloadStream(file._id);
  },
  async readFile(storageKey) {
    const stream = await mongoDriver.createReadStream(storageKey);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  },
  async remove(storageKey) {
    try {
      assertKey(storageKey);
      const bucket = gridFsBucket();
      const file = await findGridFile(bucket, storageKey);
      if (file) await bucket.delete(file._id);
    } catch {
      // best-effort cleanup
    }
  },
  baseDir() {
    return `mongodb:${GRIDFS_BUCKET}`;
  },
};

const drivers = { local: localDriver, mongodb: mongoDriver };
const activeDriver = drivers[env.privateStorageDriver];
if (!activeDriver) {
  throw new Error(
    `Unsupported PRIVATE_STORAGE_DRIVER "${env.privateStorageDriver}". Use "local" or "mongodb".`,
  );
}

export const privateStorage = activeDriver;
