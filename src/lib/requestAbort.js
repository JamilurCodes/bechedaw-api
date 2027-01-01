import { createAbortError } from "./abort.js";

/**
 * Create an AbortSignal that fires only when the client disconnects before a
 * normal response completes. `res.close` also fires after normal responses, so
 * a completed response (finish/writableEnded/writableFinished) never aborts it.
 */
export function createRequestAbortSignal(req, res) {
  const controller = new AbortController();
  let completed = false;

  const detach = () => {
    req.removeListener("aborted", onAborted);
    res.removeListener("finish", onFinish);
    res.removeListener("close", onClose);
  };

  const onAborted = () => {
    abort();
    detach();
  };

  const onFinish = () => {
    completed = true;
    detach();
  };

  const onClose = () => {
    const finishedNormally = completed || res.writableEnded || res.writableFinished;
    if (!finishedNormally) abort();
    detach();
  };

  function abort() {
    if (!controller.signal.aborted) controller.abort(createAbortError());
  }

  req.on("aborted", onAborted);
  res.on("finish", onFinish);
  res.on("close", onClose);

  if (req.aborted || res.destroyed) {
    abort();
    detach();
  }

  return {
    signal: controller.signal,
    cleanup() {
      completed = true;
      detach();
    },
  };
}
