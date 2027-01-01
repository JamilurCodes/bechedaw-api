export function createAbortError() {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error) {
  return Boolean(error && typeof error === "object" && error.name === "AbortError");
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}
