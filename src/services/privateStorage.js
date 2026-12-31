import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";

/**
 * Private document storage adapter.
 *
 * Development/default driver: local disk OUTSIDE the public web root
 * (`api/uploads/private`, git-ignored). Files are only ever readable through
 * the authenticated admin download endpoint, which streams them after an
 * authorization check. A production deployment should provide durable private
 * object storage (see README) — `PRIVATE_UPLOAD_DIR` can point at a mounted
 * private volume.
 */

const DEFAULT_DIR = fileURLToPath(new URL("../../uploads/private/", import.meta.url));
const STORAGE_KEY_RE = /^[a-f0-9-]{36}\.[a-z0-9]{1,8}$/;

function baseDir() {
  return env.privateUploadDir ? path.resolve(env.privateUploadDir) : DEFAULT_DIR;
}

function resolveKey(storageKey) {
  if (typeof storageKey !== "string" || !STORAGE_KEY_RE.test(storageKey)) {
    throw new Error("Invalid private storage key");
  }
  const full = path.resolve(baseDir(), storageKey);
  if (!full.startsWith(path.resolve(baseDir()) + path.sep)) {
    throw new Error("Invalid private storage path");
  }
  return full;
}

export const privateStorage = {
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
