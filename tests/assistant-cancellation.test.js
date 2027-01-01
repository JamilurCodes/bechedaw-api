import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

// The assistant service reads env at import time; keep this test self-contained
// and never reach a real provider.
process.env.NODE_ENV = "test";
process.env.GEMINI_API_KEY = "test-gemini-key";

const { chatWithAssistant } = await import("../src/modules/aiAssistant/service.js");
const { createRequestAbortSignal } = await import("../src/lib/requestAbort.js");

function createCategoryDb(categories = [{ name: "Phones", slug: "phones" }]) {
  const calls = [];
  const db = {
    collection(name) {
      assert.equal(name, "categories", `Unexpected collection: ${name}`);
      return {
        find(filter, options) {
          calls.push({ method: "find", filter, options });
          return {
            sort() {
              return this;
            },
            async toArray() {
              return categories;
            },
          };
        },
      };
    },
  };
  return { db, calls };
}

function geminiJsonResponse(payload) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function mockGeminiFetch(handler) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url || "");
    if (!url.includes("generativelanguage.googleapis.com")) {
      return originalFetch(input, init);
    }
    calls.push({ url, init });
    return handler({ url, init, index: calls.length });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function abortablePending(signal, onAbort) {
  return new Promise((resolve, reject) => {
    const rejectAbort = () => {
      const error = new Error("Aborted");
      error.name = "AbortError";
      if (onAbort) onAbort();
      reject(error);
    };
    if (signal?.aborted) rejectAbort();
    else signal?.addEventListener("abort", rejectAbort, { once: true });
  });
}

const listingDoc = {
  id: "listing-1",
  title: "Test Phone",
  price: 25000,
  priceMinor: 2500000,
  currency: "BDT",
  condition: "used",
  location: "Dhaka",
  category: { name: "Phones", slug: "phones" },
  images: ["https://example.com/phone.jpg"],
  status: "approved",
};

const searchMeta = {
  page: 1,
  pageSize: 6,
  limit: 6,
  total: 1,
  totalPages: 1,
  hasPrev: false,
  hasNext: false,
};

const parseSearchReply = {
  intent: "search",
  criteria: {
    q: "phone",
    category: "",
    minPrice: -1,
    maxPrice: -1,
    location: "",
    sort: "newest",
  },
  reply: "",
};

test("normal assistant request propagates the signal and returns the existing response shape", async () => {
  const { db, calls } = createCategoryDb();
  const controller = new AbortController();
  const providerSignals = [];
  const mock = mockGeminiFetch(({ init, index }) => {
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.signal.aborted, false);
    providerSignals.push(init.signal);
    return geminiJsonResponse(
      index === 1 ? parseSearchReply : { message: "I found one used phone on Bechedaw." },
    );
  });

  let searchSignal;
  try {
    const result = await chatWithAssistant(
      db,
      { message: "Find a used phone" },
      {
        signal: controller.signal,
        searchListings: async (_db, _query, options) => {
          searchSignal = options.signal;
          return { items: [listingDoc], meta: searchMeta };
        },
      },
    );

    assert.equal(result.intent, "search");
    assert.equal(result.message, "I found one used phone on Bechedaw.");
    assert.equal(result.source, "gemini");
    assert.equal(result.resultTotal, 1);
    assert.equal(result.listings.length, 1);
    assert.equal(result.listings[0].id, "listing-1");
    assert.equal(result.listings[0].available, true);
    assert.equal(result.criteria.q, "phone");
    assert.equal(mock.calls.length, 2);
    assert.equal(searchSignal, controller.signal);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.signal, controller.signal);
    assert.equal(providerSignals.length, 2);
    assert.equal(controller.signal.aborted, false);
  } finally {
    mock.restore();
  }
});

test("already-aborted signal stops before database, search or provider work", async () => {
  const controller = new AbortController();
  controller.abort();
  let dbCalls = 0;
  let generateCalls = 0;
  let searchCalls = 0;
  const db = {
    collection() {
      dbCalls += 1;
      throw new Error("database should not be queried");
    },
  };

  await assert.rejects(
    chatWithAssistant(
      db,
      { message: "Find a used phone" },
      {
        signal: controller.signal,
        generate: async () => {
          generateCalls += 1;
          return parseSearchReply;
        },
        searchListings: async () => {
          searchCalls += 1;
          return { items: [], meta: searchMeta };
        },
      },
    ),
    (error) => error?.name === "AbortError",
  );
  assert.equal(dbCalls, 0);
  assert.equal(generateCalls, 0);
  assert.equal(searchCalls, 0);
});

test("cancellation during the parse provider prevents search and summary work", async () => {
  const { db, calls } = createCategoryDb();
  const controller = new AbortController();
  let generateCalls = 0;
  let searchCalls = 0;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });

  const pending = chatWithAssistant(
    db,
    { message: "Find a used phone" },
    {
      signal: controller.signal,
      generate: async ({ signal }) => {
        generateCalls += 1;
        startedResolve();
        return abortablePending(signal);
      },
      searchListings: async () => {
        searchCalls += 1;
        return { items: [listingDoc], meta: searchMeta };
      },
    },
  );
  await started;
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  assert.equal(generateCalls, 1);
  assert.equal(searchCalls, 0);
  assert.equal(calls.length, 1);
});

test("cancellation during listing search prevents the summary provider call", async () => {
  const { db } = createCategoryDb();
  const controller = new AbortController();
  let generateCalls = 0;
  let searchCalls = 0;
  let searchStartedResolve;
  const searchStarted = new Promise((resolve) => {
    searchStartedResolve = resolve;
  });

  const pending = chatWithAssistant(
    db,
    { message: "Find a used phone" },
    {
      signal: controller.signal,
      generate: async () => {
        generateCalls += 1;
        return parseSearchReply;
      },
      searchListings: async (_db, _query, { signal }) => {
        searchCalls += 1;
        assert.equal(signal, controller.signal);
        searchStartedResolve();
        return abortablePending(signal);
      },
    },
  );
  await searchStarted;
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  assert.equal(generateCalls, 1);
  assert.equal(searchCalls, 1);
});

test("cancellation during summary does not fall back or return a partial response", async () => {
  const { db } = createCategoryDb();
  const controller = new AbortController();
  let generateCalls = 0;
  let searchCalls = 0;
  let summaryStartedResolve;
  const summaryStarted = new Promise((resolve) => {
    summaryStartedResolve = resolve;
  });

  const pending = chatWithAssistant(
    db,
    { message: "Find a used phone" },
    {
      signal: controller.signal,
      generate: async ({ signal }) => {
        generateCalls += 1;
        if (generateCalls === 1) return parseSearchReply;
        summaryStartedResolve();
        return abortablePending(signal);
      },
      searchListings: async () => {
        searchCalls += 1;
        return { items: [listingDoc], meta: searchMeta };
      },
    },
  );
  await summaryStarted;
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  assert.equal(generateCalls, 2);
  assert.equal(searchCalls, 1);
});

test("client abort aborts the installed Gemini SDK request signal and stops the assistant", async () => {
  const { db, calls } = createCategoryDb();
  const controller = new AbortController();
  let providerSignal;
  let providerStartedResolve;
  const providerStarted = new Promise((resolve) => {
    providerStartedResolve = resolve;
  });
  let providerAbortedResolve;
  const providerAborted = new Promise((resolve) => {
    providerAbortedResolve = resolve;
  });
  const mock = mockGeminiFetch(({ init }) => {
    providerSignal = init.signal;
    providerStartedResolve();
    return abortablePending(init.signal, providerAbortedResolve);
  });

  try {
    const pending = chatWithAssistant(db, { message: "Find a used phone" }, { signal: controller.signal });
    await providerStarted;
    assert.equal(mock.calls.length, 1);
    assert.equal(providerSignal.aborted, false);

    controller.abort();
    await assert.rejects(pending, (error) => error?.name === "AbortError");
    await providerAborted;
    assert.equal(providerSignal.aborted, true);
    assert.equal(mock.calls.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.signal, controller.signal);
  } finally {
    mock.restore();
  }
});

function createEventEmitters() {
  const req = new EventEmitter();
  req.aborted = false;
  const res = new EventEmitter();
  res.writableEnded = false;
  res.writableFinished = false;
  res.destroyed = false;
  return { req, res };
}

test("request abort signal ignores normal finish/close and removes all listeners", () => {
  const { req, res } = createEventEmitters();
  const { signal, cleanup } = createRequestAbortSignal(req, res);
  assert.equal(signal.aborted, false);
  assert.equal(req.listenerCount("aborted"), 1);
  assert.equal(res.listenerCount("finish"), 1);
  assert.equal(res.listenerCount("close"), 1);

  res.writableEnded = true;
  res.writableFinished = true;
  res.emit("finish");
  res.emit("close");
  assert.equal(signal.aborted, false);
  assert.equal(req.listenerCount("aborted"), 0);
  assert.equal(res.listenerCount("finish"), 0);
  assert.equal(res.listenerCount("close"), 0);
  cleanup();
});

test("request abort signal aborts on premature close or request abort and cleans listeners", () => {
  const closeCase = createEventEmitters();
  const closeAbort = createRequestAbortSignal(closeCase.req, closeCase.res);
  closeCase.res.emit("close");
  assert.equal(closeAbort.signal.aborted, true);
  assert.equal(closeCase.req.listenerCount("aborted"), 0);
  assert.equal(closeCase.res.listenerCount("finish"), 0);
  assert.equal(closeCase.res.listenerCount("close"), 0);

  const abortCase = createEventEmitters();
  const eventAbort = createRequestAbortSignal(abortCase.req, abortCase.res);
  abortCase.req.emit("aborted");
  assert.equal(eventAbort.signal.aborted, true);
  assert.equal(abortCase.req.listenerCount("aborted"), 0);
  assert.equal(abortCase.res.listenerCount("finish"), 0);
  assert.equal(abortCase.res.listenerCount("close"), 0);

  const alreadyClosed = createEventEmitters();
  alreadyClosed.res.destroyed = true;
  const earlyAbort = createRequestAbortSignal(alreadyClosed.req, alreadyClosed.res);
  assert.equal(earlyAbort.signal.aborted, true);
  assert.equal(alreadyClosed.req.listenerCount("aborted"), 0);
  assert.equal(alreadyClosed.res.listenerCount("finish"), 0);
  assert.equal(alreadyClosed.res.listenerCount("close"), 0);
});
