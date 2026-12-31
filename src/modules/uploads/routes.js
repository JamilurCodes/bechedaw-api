import { Router } from "express";
import multer from "multer";
import verifyToken from "../../middleware/verifyToken.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { AppError, asyncHandler } from "../../lib/errors.js";
import {
  DOCUMENT_MIME_TYPES,
  IMAGE_MIME_TYPES,
  MAX_UPLOAD_BYTES,
  savePrivateDocument,
  uploadPublicImage,
} from "./service.js";

function makeUploader(allowedTypes, field) {
  const instance = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 },
    fileFilter: (_req, file, cb) => {
      if (!allowedTypes.includes(file.mimetype)) {
        cb(
          new AppError(
            400,
            allowedTypes === IMAGE_MIME_TYPES
              ? "Unsupported image type. Use JPEG, PNG, WebP or GIF."
              : "Unsupported document type. Upload a PDF, JPEG, PNG or WebP file.",
            "UNSUPPORTED_FILE_TYPE",
          ),
        );
        return;
      }
      cb(null, true);
    },
  });
  const handler = instance.single(field);
  return (req, res, next) =>
    handler(req, res, (error) => {
      if (error) return next(error);
      return next();
    });
}

const imageUpload = makeUploader(IMAGE_MIME_TYPES, "image");
const documentUpload = makeUploader(DOCUMENT_MIME_TYPES, "document");

/** Mounted at /api/uploads — authenticated users only. */
const router = Router();
router.use(verifyToken, uploadLimiter);

router.post(
  "/image",
  imageUpload,
  asyncHandler(async (req, res) => {
    const image = await uploadPublicImage(req.file);
    res.status(201).json({ success: true, data: image });
  }),
);

router.post(
  "/document",
  documentUpload,
  asyncHandler(async (req, res) => {
    const document = await savePrivateDocument(req.db, req.user, req.file);
    res.status(201).json({ success: true, data: { document } });
  }),
);

export default router;
