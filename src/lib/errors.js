export class AppError extends Error {
  constructor(status, message, code = undefined, details = undefined) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message = "Invalid request", code = "BAD_REQUEST", details) =>
  new AppError(400, message, code, details);
export const unauthorized = (message = "Authentication required", code = "UNAUTHORIZED") =>
  new AppError(401, message, code);
export const forbidden = (message = "You do not have permission to perform this action", code = "FORBIDDEN") =>
  new AppError(403, message, code);
export const notFound = (message = "Resource not found", code = "NOT_FOUND") =>
  new AppError(404, message, code);
export const conflict = (message = "Request conflicts with current state", code = "CONFLICT") =>
  new AppError(409, message, code);
export const tooLarge = (message = "Payload too large", code = "PAYLOAD_TOO_LARGE") =>
  new AppError(413, message, code);
export const badGateway = (message = "Upstream service error", code = "UPSTREAM_ERROR") =>
  new AppError(502, message, code);
export const serviceUnavailable = (message = "Service unavailable", code = "SERVICE_UNAVAILABLE") =>
  new AppError(503, message, code);

/** Express 5 forwards rejected promises, this wrapper keeps handlers explicit. */
export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    error: { code: "NOT_FOUND", message: `Route not found: ${req.method} ${req.originalUrl}` },
  });
}

export function errorHandler(error, req, res, _next) {
  if (res.headersSent) return;

  if (error instanceof AppError) {
    return res.status(error.status).json({
      success: false,
      error: {
        code: error.code || "ERROR",
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }

  // Multer upload errors
  if (error?.name === "MulterError") {
    const message =
      error.code === "LIMIT_FILE_SIZE"
        ? "File is too large. Maximum allowed size is 5 MB."
        : `Upload error: ${error.message}`;
    return res.status(400).json({ success: false, error: { code: "UPLOAD_ERROR", message } });
  }

  // Body parser errors (malformed JSON / too large)
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      error: { code: "INVALID_JSON", message: "Request body is not valid JSON" },
    });
  }
  if (error?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large" },
    });
  }

  const duplicate = error?.code === 11000;
  if (duplicate) {
    return res.status(409).json({
      success: false,
      error: { code: "DUPLICATE", message: "A record with these details already exists" },
    });
  }

  // Never leak internals to clients.
  console.error(`[error] ${req.method} ${req.originalUrl}:`, error?.message || error);
  return res.status(500).json({
    success: false,
    error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred" },
  });
}
