# API instructions

- This package is an ESM Express 5 API. Entry point is `server.js`; route mounting and health endpoints are in `src/app.js`. Relative imports require explicit `.js` extensions.
- `server.js` connects MongoDB, ensures indexes outside `NODE_ENV=test`, then listens (default port 8000). Database config comes from `src/config/env.js`; `MONGODB_DB_NAME` takes precedence over `DB_NAME`. Check `.env` target before running scripts; never print or commit it.
- Keep domain code under `src/modules/<domain>`; authorization/validation is enforced by Express middleware and route/controller/service code, not by frontend visibility. Express verifies Better Auth JWTs from the web app's JWKS and loads the current user from MongoDB.
- `npm run indexes` connects to the configured database and creates indexes; it does not refuse production targets. `npm run seed` is development-only, requires the Next app to be running for Better Auth sign-up, and refuses production mode / production-looking DB names.
- Run `npm run lint` for API linting. `npm test` runs `node --test tests/*.test.js`; tests use the dedicated `bechedaw_test` database, so verify the MongoDB target before running them.
- `PRIVATE_UPLOAD_DIR` stores seller documents outside the public web root. Keep storage keys private; downloads must remain behind admin authorization.
