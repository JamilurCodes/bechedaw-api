import { GoogleGenAI, Type } from "@google/genai";
import { badGateway, badRequest, serviceUnavailable } from "../../lib/errors.js";
import { createAbortError, isAbortError, throwIfAborted } from "../../lib/abort.js";
import { env } from "../../config/env.js";
import { LISTING_CONDITIONS, LISTING_SORTS } from "../../lib/constants.js";
import { searchPublicListings } from "../listings/service.js";
import { serializeAssistantListing } from "../listings/serializer.js";

export const MAX_MESSAGE_LENGTH = 600;
export const MAX_HISTORY_MESSAGES = 6;

export function sanitizeAssistantText(value, maxLength = MAX_MESSAGE_LENGTH) {
  if (typeof value !== "string") return "";
  const withoutControls = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) || 0;
    return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
  }).join("");
  return withoutControls.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

let client = null;
function getClient() {
  if (!env.geminiApiKey) {
    throw serviceUnavailable(
      "Bechedaw Assistant is not configured on this server (missing GEMINI_API_KEY).",
      "AI_NOT_CONFIGURED",
    );
  }
  if (!client) client = new GoogleGenAI({ apiKey: env.geminiApiKey });
  return client;
}

const parseSchema = {
  type: Type.OBJECT,
  properties: {
    intent: { type: Type.STRING, enum: ["search", "info", "greeting", "other"] },
    criteria: {
      type: Type.OBJECT,
      properties: {
        q: { type: Type.STRING, description: "Short product keywords, e.g. 'iphone', 'office chair'." },
        category: { type: Type.STRING, description: "One category slug from the provided list, or empty." },
        minPrice: { type: Type.NUMBER, description: "Minimum price in the platform currency, or -1 if none." },
        maxPrice: { type: Type.NUMBER, description: "Maximum price in the platform currency, or -1 if none." },
        condition: {
          type: Type.STRING,
          enum: LISTING_CONDITIONS,
          description: "One allowed condition if the user specifies it; otherwise omit this field.",
        },
        location: { type: Type.STRING, description: "City/area mentioned by the user, or empty." },
        sort: { type: Type.STRING, enum: Object.keys(LISTING_SORTS) },
      },
      required: ["q", "category", "minPrice", "maxPrice", "location", "sort"],
    },
    reply: { type: Type.STRING, description: "Short helpful reply for info/greeting intents; empty for search." },
  },
  required: ["intent", "criteria", "reply"],
};

const summarySchema = {
  type: Type.OBJECT,
  properties: {
    message: { type: Type.STRING },
  },
  required: ["message"],
};

function describeCriteria(criteria) {
  const parts = [];
  if (criteria.q) parts.push(`keywords "${criteria.q}"`);
  if (criteria.category) parts.push(`category "${criteria.category}"`);
  if (criteria.minPrice !== undefined) parts.push(`min price ${criteria.minPrice}`);
  if (criteria.maxPrice !== undefined) parts.push(`max price ${criteria.maxPrice}`);
  if (criteria.condition) parts.push(`condition "${criteria.condition}"`);
  if (criteria.location) parts.push(`location "${criteria.location}"`);
  if (criteria.sort) parts.push(`sort "${criteria.sort}"`);
  return parts.length ? parts.join(", ") : "no specific filters";
}

/**
 * Validate model-produced criteria against strict allowlists before they touch
 * the database query builder. Anything invalid is dropped, never trusted.
 */
export function sanitizeCriteria(raw, categories) {
  const criteria = {};
  if (!raw || typeof raw !== "object") return criteria;
  const q = typeof raw.q === "string" ? raw.q.trim().slice(0, 60) : "";
  if (q) criteria.q = q;

  const categorySlugs = new Set(categories.map((c) => c.slug));
  if (typeof raw.category === "string" && categorySlugs.has(raw.category)) {
    criteria.category = raw.category;
  }

  const toPrice = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 100000000) return null;
    return Math.round(n * 100) / 100;
  };
  const minPrice = toPrice(raw.minPrice);
  const maxPrice = toPrice(raw.maxPrice);
  if (minPrice !== null) criteria.minPrice = minPrice;
  if (maxPrice !== null) criteria.maxPrice = maxPrice;
  if (criteria.minPrice !== undefined && criteria.maxPrice !== undefined && criteria.minPrice > criteria.maxPrice) {
    [criteria.minPrice, criteria.maxPrice] = [criteria.maxPrice, criteria.minPrice];
  }

  if (LISTING_CONDITIONS.includes(raw.condition)) criteria.condition = raw.condition;
  const location = typeof raw.location === "string" ? raw.location.trim().slice(0, 40) : "";
  if (location) criteria.location = location;
  if (Object.prototype.hasOwnProperty.call(LISTING_SORTS, raw.sort)) criteria.sort = raw.sort;
  return criteria;
}

async function generateJson({ systemInstruction, contents, responseSchema, signal }) {
  throwIfAborted(signal);
  const ai = getClient();
  // Gemini's `abortSignal` is documented as client-side only: it stops waiting
  // for the local request, but does not cancel the remote model operation.
  const timeoutSignal = AbortSignal.timeout(25000);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await ai.models.generateContent({
      model: env.geminiModel,
      contents,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema,
        temperature: 0.2,
        maxOutputTokens: 1024,
        abortSignal: requestSignal,
      },
    });
    throwIfAborted(signal);
    const text = response?.text;
    if (!text) throw new Error("Empty model response");
    return JSON.parse(text);
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (error?.status === 503 && error?.code === "AI_NOT_CONFIGURED") throw error;
    console.error(`[assistant] Gemini request failed: ${error?.message || error}`);
    throw badGateway(
      "Bechedaw Assistant couldn't reach the AI service right now. Please try again in a moment.",
      "AI_UPSTREAM_ERROR",
    );
  }
}

function formatHistory(history) {
  if (!Array.isArray(history)) return "";
  const lines = [];
  for (const item of history.slice(-MAX_HISTORY_MESSAGES)) {
    if (!item || typeof item.content !== "string") continue;
    const content = sanitizeAssistantText(item.content, 400);
    if (!content) continue;
    const role = item.role === "assistant" ? "Assistant" : "User";
    lines.push(`${role}: ${content}`);
  }
  return lines.length ? `Recent conversation:\n${lines.join("\n")}\n\n` : "";
}

function deterministicSummary(listings, total) {
  if (!listings.length) {
    return "I couldn't find any available listings matching that request right now. Try widening your budget, choosing a different category, or removing a filter.";
  }
  const count = listings.length;
  const intro = `I found ${total} available listing${total === 1 ? "" : "s"} on Bechedaw`;
  const names = listings
    .slice(0, 3)
    .map((l) => `${l.title} (${l.currency} ${Number(l.price).toLocaleString("en-US")}, ${l.condition}, ${l.location})`)
    .join("; ");
  return `${intro}. Here ${count === 1 ? "is a match" : "are the best matches"}: ${names}.${total > count ? " Check the listings below for more matches." : ""}`;
}

/**
 * Grounded assistant: model parses intent → validated search runs against
 * MongoDB → model summarizes ONLY the safe public result rows. Listing cards
 * in the UI always come from the database response, never from model text.
 */
export async function chatWithAssistant(db, { message, history = [] }, options = {}) {
  const {
    signal,
    generate = generateJson,
    searchListings = searchPublicListings,
  } = options;
  throwIfAborted(signal);
  getClient(); // 503 before doing any work when unconfigured
  const safeMessage = sanitizeAssistantText(message);
  if (safeMessage.length < 2) throw badRequest("Please type a short message", "INVALID_MESSAGE");
  throwIfAborted(signal);

  const categories = await db
    .collection("categories")
    .find(
      { isActive: true },
      { projection: { name: 1, slug: 1 }, ...(signal ? { signal } : {}) },
    )
    .sort({ name: 1 })
    .toArray();
  throwIfAborted(signal);
  const categoryList = categories.length
    ? categories.map((c) => `${c.name} (slug: ${c.slug})`).join(", ")
    : "none configured";

  const platform = env.platformCurrency;
  const parsePrompt = `You are the intent parser for Bechedaw.com, a community marketplace for pre-owned goods. Today is ${new Date().toISOString().slice(0, 10)}.

Platform currency: ${platform}. Currency amounts in user messages are in ${platform} unless the user explicitly names another currency (in that case use the numeric amount as-is and do not convert).
Available category slugs: ${categoryList}.
Conditions: ${LISTING_CONDITIONS.join(", ")}.
Sort options: ${Object.keys(LISTING_SORTS).join(", ")} (use "newest" when unsure).

Decide the user's intent:
- "search": the user wants product recommendations or to find items to buy. Fill criteria from what they said. Use empty strings or -1 for criteria they did not specify. Convert shorthand like "under 20k" to numbers. Map category names to the closest available slug only if clearly relevant. For sort, use "price_asc" or "price_desc" when the user asks for cheapest/best price, "popular" for popular/trending, otherwise "newest".
- "info": questions about how Bechedaw works, categories, conditions, buying, selling, payments, reviews, wishlist, or safety. Put a concise helpful answer in "reply" (2-4 sentences). Do NOT mention specific products, prices, sellers, or availability.
- "greeting": greetings or thanks. Put a short friendly reply in "reply".
- "other": anything else; give a brief reply steering back to shopping help or Bechedaw topics.

Never invent listings, prices, sellers, reviews, or stock. Never promise that an item is in stock.`;

  const parseContents = `${formatHistory(history)}User: ${safeMessage}`;
  const parsed = await generate({
    systemInstruction: parsePrompt,
    contents: parseContents,
    responseSchema: parseSchema,
    signal,
  });
  throwIfAborted(signal);

  const intent = ["search", "info", "greeting", "other"].includes(parsed?.intent) ? parsed.intent : "other";
  const criteria = sanitizeCriteria(parsed?.criteria, categories);

  if (intent !== "search") {
    const reply = typeof parsed?.reply === "string" ? parsed.reply.trim().slice(0, 1200) : "";
    return {
      intent,
      message:
        reply ||
        "I can help you find pre-owned items on Bechedaw. Tell me what you're looking for, your budget, and your city.",
      criteria: {},
      listings: [],
      meta: null,
      resultTotal: 0,
      source: "gemini",
    };
  }

  // Always run the server-side search service, even with empty criteria, so
  // results come from the live database and only approved listings.
  throwIfAborted(signal);
  let searchResult;
  try {
    searchResult = await searchListings(db, { ...criteria, page: 1, limit: 6 }, { signal });
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (isAbortError(error)) throw error;
    console.warn(`[assistant] criteria rejected by search service: ${error.message}`);
    throwIfAborted(signal);
    searchResult = await searchListings(db, { page: 1, limit: 6 }, { signal });
    for (const key of Object.keys(criteria)) delete criteria[key];
  }
  throwIfAborted(signal);

  const listings = searchResult.items.map(serializeAssistantListing);

  if (!listings.length) {
    return {
      intent: "search",
      message:
        "I couldn't find any available listings matching that request on Bechedaw right now. " +
        "Try raising your maximum budget, choosing a broader category, or removing the location or condition filter.",
      criteria,
      listings: [],
      meta: searchResult.meta,
      resultTotal: 0,
      source: "gemini",
    };
  }

  // Summary pass: model receives ONLY safe public listing fields.
  const safeRows = listings.map((l) => ({
    id: l.id,
    title: l.title,
    price: l.price,
    currency: l.currency,
    condition: l.condition,
    location: l.location,
    category: l.category,
  }));
  const summaryPrompt = `You are Bechedaw Assistant for Bechedaw.com, a community marketplace for pre-owned goods.
Summarize the search results below for the shopper in 1-3 short, friendly sentences.
STRICT RULES:
- Only mention listings present in the JSON. Never invent products, prices, sellers, reviews, ratings, discounts, shipping times, or availability.
- Use exact titles, prices and locations from the JSON; the currency is ${platform}.
- Availability: every row shown is an approved, available listing. Do not claim anything about items not shown.
- Product ID numbers may be omitted; the UI renders the listing cards.
- If the user's filters found nothing relevant, say so plainly and suggest adjusting filters.
Return JSON: {"message": "..."}`;

  throwIfAborted(signal);
  let summaryMessage = "";
  let source = "gemini";
  try {
    const summary = await generate({
      systemInstruction: summaryPrompt,
      contents: `User request: ${safeMessage}\n\nApplied filters: ${describeCriteria(criteria)}\n\nDatabase search results (${searchResult.meta.total} total, showing ${safeRows.length}):\n${JSON.stringify(safeRows)}`,
      responseSchema: summarySchema,
      signal,
    });
    throwIfAborted(signal);
    summaryMessage = typeof summary?.message === "string" ? summary.message.trim().slice(0, 1200) : "";
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (isAbortError(error)) throw error;
    // The listing data is still real and useful; fall back to a deterministic summary.
    console.warn(`[assistant] summary failed, using deterministic summary: ${error.message}`);
    source = "database-fallback";
  }

  return {
    intent: "search",
    message: summaryMessage || deterministicSummary(listings, searchResult.meta.total),
    criteria,
    listings,
    meta: searchResult.meta,
    resultTotal: searchResult.meta.total,
    source,
  };
}
