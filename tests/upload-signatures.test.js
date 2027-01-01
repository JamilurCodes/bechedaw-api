import test from "node:test";
import assert from "node:assert/strict";
import {
  detectFileMime,
  IMAGE_MIME_TYPES,
  DOCUMENT_MIME_TYPES,
  validateUploadedFile,
} from "../src/modules/uploads/service.js";

const signatures = [
  ["JPEG", "image/jpeg", [0xff, 0xd8, 0xff, 0xe0]],
  ["PNG", "image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["GIF", "image/gif", [...Buffer.from("GIF89a")]],
  ["WebP", "image/webp", [...Buffer.from("RIFF"), 0x00, 0x00, 0x00, 0x00, ...Buffer.from("WEBP")]],
  ["PDF", "application/pdf", [...Buffer.from("%PDF-1.7")]],
];

test("upload signature detection recognizes all supported binary formats", () => {
  for (const [label, expectedMime, bytes] of signatures) {
    assert.equal(detectFileMime(Buffer.from(bytes)), expectedMime, `${label} signature`);
  }
});

test("upload signature detection rejects empty and unsupported content", () => {
  assert.equal(detectFileMime(null), null);
  assert.equal(detectFileMime(Buffer.from("GIF")), null);
  assert.equal(detectFileMime(Buffer.from("not an image")), null);
});

test("upload validation rejects MIME-spoofed files and disallowed formats", () => {
  const spoofedPng = { buffer: Buffer.from("not a PNG"), mimetype: "image/png" };
  assert.throws(() => validateUploadedFile(spoofedPng, IMAGE_MIME_TYPES, "Image"), {
    code: "FILE_SIGNATURE_MISMATCH",
  });

  const gifDocument = { buffer: Buffer.from("GIF89a"), mimetype: "image/gif" };
  assert.throws(() => validateUploadedFile(gifDocument, DOCUMENT_MIME_TYPES, "Document"), {
    code: "UNSUPPORTED_FILE_TYPE",
  });
});
