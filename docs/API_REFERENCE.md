# API reference

All Express routes below are mounted at `/api` and are reached from the browser through the Next rewrite (`/api/backend/...`). Unless marked public, the endpoint requires `Authorization: Bearer <Better Auth JWT>`. Express verifies the JWT against the Better Auth JWKS and loads the live MongoDB user before authorization. Responses use `{ success: true, data: ... }` for success and `{ success: false, error: { code, message, details? } }` for errors (see the [API README](../README.md)).

Abbreviations: **Public** = no login; **User** = any active authenticated account; **Buyer** = authenticated buyer role (seller accounts can also buy); **Approved seller** = role `seller` and `sellerStatus: approved`; **Admin** = live role `admin`.

## Health and auth

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| GET | `/` | Public | Informational service landing with health/readiness paths; no database required |
| GET | `/health` | Public | Liveness only; no secrets |
| GET | `/health/ready` | Public | MongoDB readiness; returns 503 when DB is unavailable |
| `*` | `/api/auth/*` (Next-owned) | Better Auth session | Sign-up/sign-in/sign-out/session/token/JWKS handlers; not an Express route |

## Public catalog and seller listings

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| GET | `/categories` | Public | Active categories and live listing counts |
| GET | `/categories/:slug` | Public | Active category details |
| GET | `/listings` | Public | Server search: `q`, `category`, `minPrice`, `maxPrice`, `condition`, `location`, `sort`, `page`, `limit`; `sort` allowlist: `newest`, `price_asc`, `price_desc`, `popular` |
| GET | `/listings/facets` | Public | Public-filter facets |
| GET | `/listings/:id` | Public | Approved, available listing only |
| GET | `/listings/:id/reviews` | Public | Listing reviews and rating summary; paginated |
| GET | `/reviews/recent` | Public | Recent public reviews |
| GET | `/reviews/listing/:listingId` | Public | Listing review query; paginated |
| POST | `/contact` | Public | Rate-limited (5 per 15 minutes); strict `{ name, email, subject, message }` schema; sanitizes to plain text, persists to `contactMessages`, and emails via SMTP when configured (`delivered: false` otherwise; never throws on missing SMTP) |
| GET | `/seller/listings` | Approved seller | Own listings, optional status and pagination |
| POST | `/seller/listings` | Approved seller | Strict listing schema; title/description/category/condition/price/location/1–6 image URLs; creates pending listing |
| GET | `/seller/listings/:id` | Approved seller | Own listing only |
| PATCH | `/seller/listings/:id` | Approved seller | Strict allowed listing fields; reserved/sold listings are protected; edit returns to moderation |
| DELETE | `/seller/listings/:id` | Approved seller | Soft archive; history preserved; cannot archive sold/reserved listing |

Prices are decimal input values but are normalized/stored as integer minor units. Public reads never expose pending, rejected, archived or sold inventory as purchasable.

## User, wishlist, seller applications and uploads

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| GET | `/users/me` | User | Current safe profile DTO |
| PATCH | `/users/me` | User | Strict name/profileImage/phone/address allowlist; role/status/ban fields rejected |
| GET | `/wishlist` | User | Current user's approved saved listings |
| POST | `/wishlist/:listingId` | User | Add valid approved listing; duplicate-safe |
| DELETE | `/wishlist/:listingId` | User | Remove only from current user's wishlist |
| GET | `/seller-applications/me` | User | Current/latest seller application, nullable |
| POST | `/seller-applications` | Buyer | Business name/description + owned private document ID; duplicate pending applications rejected |
| POST | `/uploads/image` | User | Multipart field `image`; allowlisted image MIME, size limited; ImgBB-backed public URL |
| POST | `/uploads/document` | User | Multipart field `document`; private PDF/JPEG/PNG/WebP; never returns storage key |

## Orders, Stripe payments, reviews and notifications

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| POST | `/payments/checkout` | Buyer | Strict listing ID + validated shipping address; amount/currency come from MongoDB |
| GET | `/payments/verify?session_id=...` | Buyer/order owner | Retrieves Checkout Session from Stripe and verifies metadata, ownership, amount, currency and paid state; idempotent |
| POST | `/payments/webhook` | Stripe signature (`stripe-signature` + `STRIPE_WEBHOOK_SECRET`) | Optional additive webhook; raw-body signature verification, event-ID deduplication in `stripeWebhookEvents`, reuses `processPaidSession`; returns 503 `WEBHOOK_NOT_CONFIGURED` when the secret or Stripe key is unset |
| GET | `/payments/status/:orderId` | Buyer/order owner | Protected status sync; pending state may be synchronized from Stripe |
| GET | `/payments/receipt/:orderId` | Owning buyer or Admin | PDF only for paid, non-refunded order |
| GET | `/orders/my` | Buyer | Own orders, filters and pagination |
| GET | `/orders/:id` | Buyer or involved seller | Viewer-scoped order details |
| POST | `/orders/:id/ship` | Involved approved seller | Only valid paid/confirmed transition |
| POST | `/orders/:id/deliver` | Owning buyer | Only after shipment |
| POST | `/orders/:id/cancel` | Owning buyer | Only eligible pending unpaid order |
| GET | `/seller/sales` | Approved seller | Own sales, filters and pagination |
| POST | `/reviews` | User | Strict orderId/rating (1–5)/comment; only owning buyer after paid delivery; one per order |
| GET | `/reviews/my` | User | Current user's reviews |
| GET | `/notifications` | User | Own notifications, optional `unread=true`, pagination and unread count |
| GET | `/notifications/unread-count` | User | Own unread count |
| POST | `/notifications/read-all` | User | Mark only own notifications read |
| POST | `/notifications/:id/read` | User | Mark only own notification read |

The Stripe webhook is optional and additive: checkout and `GET /payments/verify` work without it. The protected return-verification endpoint remains the primary browser-return path; the webhook is mounted before `express.json` with `express.raw({ type: "application/json" })` so signature verification uses the exact payload. Without `STRIPE_WEBHOOK_SECRET` the endpoint returns 503 and is safely disabled.

## Dashboards and Bechedaw Assistant

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| GET | `/dashboard/buyer` | User | MongoDB aggregation-backed buyer overview |
| GET | `/dashboard/seller` | Approved seller | MongoDB aggregation-backed seller overview |
| GET | `/dashboard/admin` | Admin | MongoDB aggregation-backed platform overview |
| POST | `/assistant/chat` | User by default; configurable with `CHATBOT_REQUIRE_AUTH=false` | `{ message, history? }`; size-limited/rate-limited; product results come from public listing search |

## Admin management

| Method | Path | Access | Input/behavior |
| --- | --- | --- | --- |
| GET | `/admin/users` | Admin | `q`, `role`, `banned`, pagination; safe user DTOs only |
| GET | `/admin/users/:id` | Admin | Safe profile + activity counts, no auth secrets |
| PATCH | `/admin/users/:id/ban` | Admin | `{ banned, reason? }`; cannot ban admin/self; ban invalidates protected API use |
| GET | `/admin/seller-applications` | Admin | Status/search/pagination and private-safe application metadata |
| GET | `/admin/seller-applications/:id` | Admin | Application detail |
| GET | `/admin/seller-applications/:id/document` | Admin | Authorized streamed private download; access is audited |
| POST | `/admin/seller-applications/:id/approve` | Admin | Optional decision note; promotes applicant to approved seller |
| POST | `/admin/seller-applications/:id/reject` | Admin | Required reason/note; rejected applicant remains a buyer |
| GET | `/admin/sellers` | Admin | Seller status/search/pagination |
| POST | `/admin/sellers/:userId/approve` | Admin | Approve pending seller account |
| POST | `/admin/sellers/:userId/reject` | Admin | Reject seller account with note |
| POST | `/admin/sellers/:userId/make-seller` | Admin | Controlled user-to-approved-seller promotion |
| GET | `/admin/listings` | Admin | Search/filter/pagination including moderation state and seller |
| PATCH | `/admin/listings/:id/status` | Admin | Approve/reject/pending transition with note |
| PATCH | `/admin/listings/:id/feature` | Admin | `{ featured: boolean }`; only eligible live listings |
| DELETE | `/admin/listings/:id` | Admin | Soft removal with optional moderation note |
| GET | `/admin/categories` | Admin | All categories with attached listing counts |
| POST | `/admin/categories` | Admin | Strict name/slug/description/image/active schema |
| PATCH | `/admin/categories/:id` | Admin | Strict allowlisted category fields |
| DELETE | `/admin/categories/:id` | Admin | Conflict when listings still reference the category |
| GET | `/admin/orders` | Admin | Search/status/payment/date filters and pagination |
| GET | `/admin/orders/:id` | Admin | Any order details and payment attempts |
| POST | `/admin/orders/:id/refund` | Admin | Required reason; server-side Stripe refund with idempotency |
| GET | `/admin/transactions` | Admin | Payment status/search/pagination and settled totals |
| GET | `/admin/reviews` | Admin | Rating/search/pagination |
| DELETE | `/admin/reviews/:id` | Admin | Remove review, recalculate listing aggregate and audit |
| GET | `/admin/audit-logs` | Admin | Paginated admin audit history |

All endpoints validate external values in Express. Exact validation messages and response DTOs are defined alongside each module's controller/service; frontend role visibility is not an authorization boundary.

Security defaults: responses set `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer` (`x-powered-by` disabled); CORS uses an exact allowlist; general/write/payment/upload/AI/contact rate limiters apply and skip only in `NODE_ENV=test`; malformed JSON returns a structured error envelope. Contact messages are stored as plain text (control characters and HTML tags removed) and email HTML escapes all fields.
