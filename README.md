# Bechedaw.com — API Server

Express 5 ESM API for Bechedaw.com. It talks to MongoDB through the native `mongodb` driver, verifies Better Auth-issued JWTs against the web app's JWKS, integrates Stripe Checkout (with an optional webhook), exposes public catalog search and dashboards, stores private seller documents, sends optional SMTP email, and grounds the Bechedaw Assistant in live listings.

This repository is self-contained for API setup. The companion Next.js client lives in the separate `bechedaw-web` repository (sibling `../web` in a combined workspace). See [`docs/API_REFERENCE.md`](./docs/API_REFERENCE.md) for every route group and the production deployment notes below.

## Requirements

- Node.js 22+ and npm
- MongoDB (local or hosted); use the same MongoDB URI/database as `../web`
- Running web app (`../web`) for Better Auth/JWKS issuance and the development seed script
- Optional: Stripe test credentials, Stripe webhook signing secret, Gemini API key, ImgBB API key, SMTP server

## Setup

1. Copy `.env.example` to `.env` and configure values matching `../web/.env`:

   ```bash
   cp .env.example .env
   ```

2. Install dependencies from this directory:

   ```bash
   npm ci
   ```

3. Start the API:

   ```bash
   npm run dev
   ```

   Service landing: `GET http://localhost:8000/`  
   Liveness: `GET http://localhost:8000/api/health`  
   Readiness (includes MongoDB ping): `GET http://localhost:8000/api/health/ready`

`npm start` connects to MongoDB, runs idempotent index creation (outside `NODE_ENV=test`), and starts the server. Run `npm run seed` only against a development database while the web app is running; seed accounts are provisioned through Better Auth and generated local passwords are stored in git-ignored `.seed-credentials.json`.

## Environment variables

| Name | Required | Purpose |
| --- | --- | --- |
| `NODE_ENV` | No | `development`, `production`, or `test` (tests force `test`) |
| `PORT` | No | API port, default `8000` |
| `MONGODB_URI` | Yes | MongoDB connection string, shared with `../web` |
| `MONGODB_DB_NAME` | Yes | Database name (`DB_NAME` is a fallback) |
| `BETTER_AUTH_URL` | Yes | Public Next.js origin, used to fetch JWKS and validate JWT issuer |
| `CLIENT_URL` | No | Web origin used in return URLs (falls back to `BETTER_AUTH_URL`) |
| `CORS_ORIGINS` | Yes | Comma-separated exact browser origins allowed by CORS |
| `JWT_AUDIENCE` | No | Required JWT audience, default `bechedaw-api` |
| `STRIPE_SECRET_KEY`, `STRIPE_CURRENCY` | No | Stripe Checkout credentials/currency; checkout reports a controlled unavailable response when absent |
| `STRIPE_WEBHOOK_SECRET` | No | Optional Stripe webhook signing secret; leave blank to disable `POST /api/payments/webhook` (returns 503) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | No | Optional Bechedaw Assistant provider |
| `CHATBOT_REQUIRE_AUTH` | No | Default `true`; set `false` to allow anonymous assistant requests |
| `IMGBB_API_KEY` | No | Optional public image uploads |
| `PRIVATE_STORAGE_DRIVER` | No | `local` (default outside Vercel) or `mongodb` (GridFS private bucket; defaults to `mongodb` on Vercel) |
| `PRIVATE_UPLOAD_DIR` | No | Optional filesystem directory for private seller documents when using the `local` driver (outside the web root) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | No | Optional SMTP delivery; email safely skips when unconfigured |
| `CONTACT_TO_EMAIL` | No | Contact-form recipient; defaults to `EMAIL_FROM` or `support@bechedaw.com` |

`.env` files are local secrets and must not be committed. Provider keys stay in this package and must never be exposed through web `NEXT_PUBLIC_*` variables.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start with nodemon |
| `npm start` | Start production server and ensure indexes |
| `npm run lint` | ESLint |
| `npm test` | Run integration tests against `bechedaw_test` |
| `npm run indexes` | Ensure indexes on the configured database |
| `npm run seed` | Seed local demo data (requires the web app running) |

Recommended verification order:

```bash
npm run lint
npm test
```

## Source layout

- `server.js` — connect to MongoDB, ensure indexes, listen, graceful shutdown
- `src/app.js` — Express app assembly, CORS allowlist, security headers, middleware/route order
- `src/config/` — environment parsing, MongoDB connection, index definitions
- `src/middleware/` — JWT verification/live user loading, role guards, rate limiting, database attachment
- `src/lib/` — errors, validation helpers, schemas, currency/ID/format helpers
- `src/services/` — email adapter, notification/audit helpers, private document storage
- `src/modules/` — feature modules (`users`, `wishlist`, `notifications`, `uploads`, `categories`, `listings`, `sellerApplications`, `orders`, `payments`, `reviews`, `dashboard`, `aiAssistant`, `contact`, `admin`)
- `tests/` — `node:test` integration suite

## Key behaviors and security

- **Authentication/authorization:** `verifyToken` verifies EdDSA JWT signature, issuer, audience, and expiry against `${BETTER_AUTH_URL}/api/auth/jwks`, then loads the current user from MongoDB. Roles, `sellerStatus`, and `isBanned` always come from the live database, never from token claims. Protected routes layer middleware and route-level ownership checks (orders, payments, wishlist, notifications, uploads, seller listings).
- **Validation:** controllers use `zod` strict schemas and reject unexpected fields. Money is derived server-side from listing documents; browser-supplied prices are never trusted. Public listing search uses allowlisted filters/sorts and bounded pagination.
- **Rate limiting:** `generalLimiter` applies to `/api`; write, payment, upload, AI, and contact limiters are applied to sensitive routes. Limiters skip only when `NODE_ENV=test`. The built-in in-memory store is per process/isolate and is not a global quota across Vercel instances; keep it as defense-in-depth and configure appropriate Vercel edge/WAF limits for globally enforced abuse controls. No Redis or other rate-limit infrastructure is required by this code.
- **Security headers:** API responses set a restrictive JSON-safe CSP (`default-src 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `X-Permitted-Cross-Domain-Policies: none`, `Permissions-Policy`, and `Referrer-Policy: no-referrer`; HTTPS production responses add HSTS and `x-powered-by` is disabled.
- **Contact endpoint:** `POST /api/contact` is public, rate-limited (5 requests per 15 minutes), validated with a strict schema, and sanitizes messages to plain text (control characters and HTML tags removed, newlines normalized). Messages are persisted to `contactMessages` and sent to `CONTACT_TO_EMAIL` through the existing nodemailer adapter when SMTP is configured; without SMTP the request still succeeds with `delivered: false` and never throws.
- **Stripe Checkout:** amount/currency come from MongoDB. The protected return-verification endpoint (`GET /api/payments/verify`) and status polling remain authoritative and unchanged in behavior; they retrieve the Checkout Session from Stripe and validate ownership, metadata, amount, currency, and paid state before atomically claiming payment/order/listing.
- **Optional Stripe webhook:** `POST /api/payments/webhook` is mounted in `src/app.js` before `express.json` with `express.raw({ type: "application/json" })`, so signature verification uses the exact raw payload. It requires `STRIPE_WEBHOOK_SECRET` and a configured Stripe key (otherwise 503), verifies `stripe-signature` with Stripe's SDK, rejects missing/invalid signatures, deduplicates events by Stripe event ID using `_id` plus the `stripeWebhookEvents` collection, and reuses the same `processPaidSession` validation/atomic state transitions as return verification. The webhook is optional and additive: checkout and return verification do not depend on it. No real Stripe card transaction or live webhook delivery is exercised by the automated tests.
- **Seller documents/uploads:** multer uses memory storage with a 5 MB limit and one file. MIME allowlists are checked against JPEG/PNG/GIF/WebP/PDF binary signatures before upload; spoofed content is rejected. Private documents are stored through the private storage adapter and streamed only to authorized admins; uploads are audited. Public images require `IMGBB_API_KEY`.
- **AI assistant:** request schema limits message length (600) and history (6); markup and control characters are removed before user/history text is sent to Gemini, and `sanitizeCriteria` enforces category slug, condition, sort, and price bounds. Listing facts in product cards always come from MongoDB search results, not model output. Without `GEMINI_API_KEY` the route returns a controlled 503 `AI_NOT_CONFIGURED`. `POST /api/assistant/chat` creates an `AbortSignal` from premature client disconnects (ignoring normal response finish/close and removing listeners afterward), passes it through assistant DB calls and the installed `@google/genai` `abortSignal` config, and stops before subsequent categories/search/summary stages when cancelled. Gemini documents `abortSignal` as client-side only: it stops waiting for the local request and any later assistant work, but it does not cancel the remote model execution or guarantee that provider billing stops. Database cursor/query cancellation uses the MongoDB driver's experimental `signal` option where supported.
- **Reviews:** only the buyer of a paid, delivered order can create one review per order; rating filter/order ID inputs are validated and MongoDB unique index prevents duplicates.
- **Notifications:** recipient-scoped reads/updates; audit logs are admin-only.

## Indexes

`src/config/indexes.js` creates indexes idempotently (startup outside test mode or `npm run indexes`), including unique indexes for user email, category slug, reviews per order, private uploads, and Stripe webhook `eventId`. If duplicate data prevents a unique index, the script skips it with a warning instead of deleting data.

## Integration tests

`npm test` runs `node --test tests/*.test.js`. The suite requires `MONGODB_URI` (from `.env` or environment) and always forces the database name to `bechedaw_test`, so the normal development/production database is not mutated. It starts a local JWKS server with generated EdDSA keys, signs test JWTs, and creates per-run fixtures that are cleaned up afterward.

Covered workflows include: health/readiness, security headers, malformed JSON, live-user auth/bans, role boundaries, profile allowlists, listing search/filter/pagination, seller listing submission, wishlist isolation, contact validation/sanitization/SMTP-safe skip, seller application and seller account approve/reject, listing moderation approve/reject, signed Stripe webhook verification/idempotency/mismatch rejection, payment verification input/ownership/receipt checks, order ship/deliver/cancel transitions, duplicate payment prevention, review eligibility/duplicates, assistant request validation/criteria sanitization/normal responses/client-disconnect cancellation, analytics dashboards, notifications scoping/read state, and upload validation/private document storage. Assistant cancellation unit tests cover pre-aborted signals, cancellation during parse/search/summary stages, no subsequent work after abort, the mocked Gemini SDK `abortSignal` path, and abort-listener cleanup.

The suite deliberately does not make external network calls to Stripe, Gemini, ImgBB, or SMTP; assistant tests use a mocked `fetch` response/abort path instead of a real Gemini request. A real Stripe test-card payment, live webhook delivery, live Gemini response, and SMTP delivery remain external manual checks. Do not claim they passed without running them with real credentials.

## Vercel serverless deployment

The repository includes `vercel.json` and `api/index.js`, which wraps the Express app as a Vercel Node.js function. On Vercel, `PRIVATE_STORAGE_DRIVER` defaults to `mongodb` so private seller documents are stored durably in MongoDB GridFS (`privateUploadFiles.files` / `.chunks`) instead of the ephemeral filesystem. Set `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_URL`, `CORS_ORIGINS`, `CLIENT_URL`, `JWT_AUDIENCE`, and the provider keys as Vercel production environment variables, then deploy with `vercel --prod`. Do not upload `.env` files; `.vercelignore` excludes them.

## Production deployment

This package is a long-running Node.js service locally and can also run as a Vercel serverless function using the included `api/index.js` entrypoint. Use placeholder values from your hosting provider; never commit production secrets.

1. Provision MongoDB (for example MongoDB Atlas or a secured self-hosted replica set) and create a dedicated database user with read/write access to the Bechedaw database. Enable TLS, network restrictions, backups, and monitoring. Give the web and API services the same `MONGODB_URI` and database name (`MONGODB_DB_NAME` for the API, `DB_NAME` for the web app).
2. Configure API environment variables from `.env.example`:
   - Required: `NODE_ENV=production`, `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_URL=https://YOUR_WEB_DOMAIN`, `CLIENT_URL=https://YOUR_WEB_DOMAIN`, `CORS_ORIGINS=https://YOUR_WEB_DOMAIN`, `JWT_AUDIENCE` matching the web app. Production startup rejects missing database/auth/CORS/JWT settings, localhost or non-HTTPS web origins, a local MongoDB target, and mismatched auth/client origins; errors name variables but never print values.
   - Recommended/required for enabled features: `STRIPE_SECRET_KEY`, `STRIPE_CURRENCY`, optional `STRIPE_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `CHATBOT_REQUIRE_AUTH`, `IMGBB_API_KEY`.
   - Email: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `CONTACT_TO_EMAIL`. Leave blank to run without email; contact messages still persist with `delivered: false`.
   - Storage: on Vercel use `PRIVATE_STORAGE_DRIVER=mongodb` (default on Vercel) for durable GridFS storage. On long-running hosts you can alternatively set `PRIVATE_STORAGE_DRIVER=local` and point `PRIVATE_UPLOAD_DIR` at an absolute path on a persistent volume outside the application source tree; the default `uploads/private/` directory is local-only and ephemeral on most hosts.
   - `PORT` is provider-assigned or `8000`; do not hardcode a public port in code.
3. Install with `npm ci --omit=dev`, then start with `npm start`. Startup connects to MongoDB, runs idempotent index creation, and listens on `PORT`.
4. Expose `GET /api/health` for liveness and `GET /api/health/ready` for readiness checks. Route HTTPS traffic to the service and keep the API origin reachable from the web server for `/api/backend/*` rewrites.
5. Stripe webhook (optional): register `https://YOUR_API_DOMAIN/api/payments/webhook` in Stripe for the events handled by `src/modules/payments/webhook.js` (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`) and place the signing secret in `STRIPE_WEBHOOK_SECRET`. If webhook support is not needed, leave the secret blank; the route returns 503 and protected `GET /api/payments/verify` remains the primary payment-confirmation path.
6. Mount persistent private storage at `PRIVATE_UPLOAD_DIR` and back it up. Ensure the service user can read/write it. Public listing images still require `IMGBB_API_KEY`.
7. After deployment, verify `https://YOUR_API_DOMAIN/api/health/ready`, sign in through the web app, check a protected `/api/users/me` call through the Next rewrite, and run the external acceptance plan with real provider test credentials.

Real Google OAuth, Stripe card payments/live webhook delivery, live Gemini responses, ImgBB uploads, SMTP delivery, and production hosting were not verified by local automated tests.
