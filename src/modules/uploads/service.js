import { badGateway, badRequest, serviceUnavailable } from "../../lib/errors.js";
import { isHttpUrl } from "../../lib/schemas.js";
import { env } from "../../config/env.js";
import { privateStorage } from "../../services/privateStorage.js";

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const DOCUMENT_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

const MIME_EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
};

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Detect the supported formats from their binary signatures, not request headers. */
export function detectFileMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/)) return "image/gif";
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  return null;
}

export function validateUploadedFile(file, allowedTypes, label) {
  if (!file?.buffer?.length) throw badRequest(`${label} file is required`, "FILE_REQUIRED");
  if (!allowedTypes.includes(file.mimetype)) {
    throw badRequest(`Unsupported ${label.toLowerCase()} type.`, "UNSUPPORTED_FILE_TYPE");
  }
  if (detectFileMime(file.buffer) !== file.mimetype) {
    throw badRequest("File contents do not match the declared file type.", "FILE_SIGNATURE_MISMATCH");
  }
}

/**
 * Upload a public listing/profile image to ImgBB. Only the trusted URL returned
 * by ImgBB is stored; arbitrary client-supplied URLs are validated separately.
 */
export async function uploadPublicImage(file) {
  validateUploadedFile(file, IMAGE_MIME_TYPES, "Image");
  if (!env.imgbbApiKey) {
    throw serviceUnavailable(
      "Image uploads are not configured on this server. Paste a direct image URL instead.",
      "UPLOADS_NOT_CONFIGURED",
    );
  }

  const form = new FormData();
  form.append("image", file.buffer.toString("base64"));
  form.append("name", String(file.originalname || "bechedaw-image").slice(0, 80));

  let response;
  try {
    response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.imgbbApiKey)}`,
      { method: "POST", body: form, signal: AbortSignal.timeout(20000) },
    );
  } catch (error) {
    console.error(`[uploads] ImgBB request failed: ${error.message}`);
    throw badGateway("Image hosting is unreachable right now. Please try again.", "UPLOAD_FAILED");
  }

  const payload = await response.json().catch(() => null);
  const url = payload?.data?.url || payload?.data?.display_url;
  if (!response.ok || !payload?.success || typeof url !== "string" || !isHttpUrl(url)) {
    console.error(`[uploads] ImgBB rejected upload: status ${response.status} ${payload?.error?.message || ""}`);
    throw badGateway("Image upload failed. Please try a different image.", "UPLOAD_FAILED");
  }

  return {
    url,
    displayUrl: payload.data.display_url || url,
    thumb: payload.data.thumb?.url || null,
    width: payload.data.width || null,
    height: payload.data.height || null,
  };
}

/** Persist a private verification document outside the public web root. */
export async function savePrivateDocument(db, user, file) {
  validateUploadedFile(file, DOCUMENT_MIME_TYPES, "Document");
  if (file.size > MAX_UPLOAD_BYTES) throw badRequest("File is too large. Maximum allowed size is 5 MB.");

  const extension = MIME_EXTENSIONS[file.mimetype] || "bin";
  const storageKey = await privateStorage.save(file.buffer, extension);
  const originalName = String(file.originalname || `document.${extension}`)
    .replace(/^.*[\\/]/, "")
    .replace(/[^\w.\-() ]/g, "_")
    .slice(0, 120);

  const doc = {
    ownerId: String(user.id),
    purpose: "seller-document",
    storageKey,
    originalName,
    mimeType: file.mimetype,
    size: file.size,
    createdAt: new Date(),
  };
  try {
    const result = await db.collection("privateUploads").insertOne(doc);
    return {
      documentId: String(result.insertedId),
      originalName,
      mimeType: file.mimetype,
      size: file.size,
    };
  } catch (error) {
    await privateStorage.remove(storageKey);
    throw error;
  }
}
