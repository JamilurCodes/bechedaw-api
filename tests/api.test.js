import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// Load API .env before choosing a database. Tests always override the database
// name so the normal development/production database is never mutated.
await import("dotenv/config");

const runId = randomUUID();
const hasMongoUri = Boolean(process.env.MONGODB_URI);
const testDbName = "bechedaw_test";
let db;
let client;
let appServer;
let jwksServer;
let apiBase;
let publicKey;
let privateKey;
let users;
let category;
let listings;

const testKeys = { kid: `bechedaw-test-${runId}` };

function startJwksServer(jwk) {
  return createServer((req, res) => {
    if (req.url !== "/api/auth/jwks") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
}

async function tokenFor(user, overrides = {}) {
  return new SignJWT({ email: user.email, role: "untrusted-token-role", ...overrides })
    .setProtectedHeader({ alg: "EdDSA", kid: testKeys.kid })
    .setSubject(String(user._id))
    .setIssuer(process.env.BETTER_AUTH_URL)
    .setAudience(process.env.JWT_AUDIENCE || "bechedaw-api")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function request(path, { user, method = "GET", body, headers = {} } = {}) {
  const finalHeaders = new Headers(headers);
  if (body !== undefined) finalHeaders.set("content-type", "application/json");
  if (user) finalHeaders.set("authorization", `Bearer ${await tokenFor(user)}`);
  return fetch(`${apiBase}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  if (!hasMongoUri) return;

  process.env.NODE_ENV = "test";
  process.env.MONGODB_DB_NAME = testDbName;
  process.env.DB_NAME = testDbName;
  process.env.JWT_AUDIENCE = "bechedaw-api";

  ({ publicKey, privateKey } = await generateKeyPair("EdDSA"));
  const jwk = { ...(await exportJWK(publicKey)), kid: testKeys.kid, use: "sig", alg: "EdDSA" };
  jwksServer = startJwksServer(jwk).listen(0, "127.0.0.1");
  await once(jwksServer, "listening");
  const jwksAddress = jwksServer.address();
  const jwksUrl = `http://127.0.0.1:${jwksAddress.port}`;
  process.env.BETTER_AUTH_URL = jwksUrl;
  process.env.CLIENT_URL = jwksUrl;
  process.env.CORS_ORIGINS = jwksUrl;

  // Import after test env overrides so config captures only this isolated DB and JWKS URL.
  const [{ createApp }, database] = await Promise.all([
    import("../src/app.js"),
    import("../src/config/db.js"),
  ]);
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 12000 });
  await client.connect();
  db = client.db(testDbName);
  const connectedDb = await database.connectToDatabase();
  assert.equal(connectedDb.databaseName, testDbName);

  appServer = createApp().listen(0, "127.0.0.1");
  await once(appServer, "listening");
  apiBase = `http://127.0.0.1:${appServer.address().port}`;

  const now = new Date();
  users = {
    admin: { _id: new ObjectId(), name: "Test Admin", email: `admin-${runId}@test.invalid`, role: "admin", sellerStatus: null, isBanned: false, emailVerified: true, createdAt: now, testRunId: runId },
    buyer: { _id: new ObjectId(), name: "Test Buyer", email: `buyer-${runId}@test.invalid`, role: "user", sellerStatus: null, isBanned: false, emailVerified: true, createdAt: now, testRunId: runId },
    seller: { _id: new ObjectId(), name: "Test Seller", email: `seller-${runId}@test.invalid`, role: "seller", sellerStatus: "approved", isBanned: false, emailVerified: true, businessName: "Test Shop", createdAt: now, testRunId: runId },
    pending: { _id: new ObjectId(), name: "Pending Seller", email: `pending-${runId}@test.invalid`, role: "seller", sellerStatus: "pending", isBanned: false, emailVerified: true, createdAt: now, testRunId: runId },
    banned: { _id: new ObjectId(), name: "Banned User", email: `banned-${runId}@test.invalid`, role: "user", sellerStatus: null, isBanned: true, emailVerified: true, createdAt: now, testRunId: runId },
  };
  await db.collection("users").insertMany(Object.values(users));

  category = {
    _id: new ObjectId(),
    name: `Bechedaw test ${runId.slice(0, 8)}`,
    slug: `bechedaw-test-${runId.slice(0, 8)}`,
    description: "Test-only category",
    image: "",
    isActive: true,
    createdAt: now,
    updatedAt: now,
    testRunId: runId,
  };
  await db.collection("categories").insertOne(category);

  listings = [
    { _id: new ObjectId(), title: `BechedawTest phone Alpha ${runId.slice(0, 6)}`, description: "A reliable used phone with a clean display and tested battery for everyday use.", images: ["https://example.com/phone-alpha.jpg"], priceMinor: 1250000, currency: "BDT", categoryId: category._id, condition: "used", location: "Dhaka Dhanmondi", sellerId: String(users.seller._id), status: "approved", moderationNote: "", isFeatured: false, views: 33, archivedAt: null, reservation: null, createdAt: new Date(now.getTime() - 3000), updatedAt: now, testRunId: runId },
    { _id: new ObjectId(), title: `BechedawTest phone Bravo ${runId.slice(0, 6)}`, description: "A second used phone, tested and ready for its next owner, with charger included.", images: ["https://example.com/phone-bravo.jpg"], priceMinor: 2250000, currency: "BDT", categoryId: category._id, condition: "used", location: "Dhaka Mirpur", sellerId: String(users.seller._id), status: "approved", moderationNote: "", isFeatured: true, views: 90, archivedAt: null, reservation: null, createdAt: new Date(now.getTime() - 2000), updatedAt: now, testRunId: runId },
    { _id: new ObjectId(), title: `BechedawTest camera Charlie ${runId.slice(0, 6)}`, description: "Mirrorless camera with lens, tested sensor, clear photos and a useful carry case.", images: ["https://example.com/camera-charlie.jpg"], priceMinor: 5200000, currency: "BDT", categoryId: category._id, condition: "like-new", location: "Chattogram", sellerId: String(users.seller._id), status: "approved", moderationNote: "", isFeatured: false, views: 17, archivedAt: null, reservation: null, createdAt: new Date(now.getTime() - 1000), updatedAt: now, testRunId: runId },
  ];
  await db.collection("listings").insertMany(listings);
});

after(async () => {
  if (appServer) await new Promise((resolve) => appServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  if (db) {
    await Promise.all([
      db.collection("users").deleteMany({ testRunId: runId }),
      db.collection("categories").deleteMany({ testRunId: runId }),
      db.collection("listings").deleteMany({ testRunId: runId }),
      db.collection("auditLogs").deleteMany({ "details.testRunId": runId }),
    ]);
  }
  if (client) await client.close();
  if (process.env.NODE_ENV === "test") {
    const database = await import("../src/config/db.js");
    await database.closeDatabase();
  }
});

test("Bechedaw API auth, roles, search, listing writes and wishlist", { skip: !hasMongoUri }, async (t) => {
  const health = await request("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).data.service, "bechedaw-api");

  await t.test("protects private endpoints and loads the live DB user", async () => {
    const anonymous = await request("/api/users/me");
    assert.equal(anonymous.status, 401);

    const me = await request("/api/users/me", { user: users.buyer });
    assert.equal(me.status, 200);
    const payload = await me.json();
    assert.equal(payload.data.user.id, String(users.buyer._id));
    assert.equal(payload.data.user.role, "user");

    const banned = await request("/api/users/me", { user: users.banned });
    assert.equal(banned.status, 403);
    assert.equal((await banned.json()).error.code, "ACCOUNT_BANNED");
  });

  await t.test("enforces buyer/admin/seller role boundaries", async () => {
    const adminOnly = await request("/api/admin/categories", { user: users.buyer });
    assert.equal(adminOnly.status, 403);

    const pendingSeller = await request("/api/seller/listings", { user: users.pending });
    assert.equal(pendingSeller.status, 403);

    const admin = await request("/api/admin/categories", { user: users.admin });
    assert.equal(admin.status, 200);
  });

  await t.test("rejects protected profile fields and allows a safe profile update", async () => {
    const forged = await request("/api/users/me", {
      user: users.buyer,
      method: "PATCH",
      body: { name: "Changed Name", role: "admin" },
    });
    assert.equal(forged.status, 400);

    const safe = await request("/api/users/me", {
      user: users.buyer,
      method: "PATCH",
      body: { name: "Updated Test Buyer", phone: "+8801712345678" },
    });
    assert.equal(safe.status, 200);
    const payload = await safe.json();
    assert.equal(payload.data.user.name, "Updated Test Buyer");
    assert.equal(payload.data.user.role, "user");
  });

  await t.test("searches MongoDB server-side with filters and stable page metadata", async () => {
    const q = encodeURIComponent("BechedawTest");
    // The unique category scopes this search to this run's test-only fixtures.
    const first = await request(
      `/api/listings?q=${q}&category=${category.slug}&condition=used&minPrice=10000&maxPrice=30000&location=Dhaka&sort=price_asc&page=1&limit=1`,
    );
    assert.equal(first.status, 200);
    const firstPayload = await first.json();
    assert.equal(firstPayload.data.items.length, 1);
    assert.equal(firstPayload.data.items[0].id, String(listings[0]._id));
    assert.equal(firstPayload.data.meta.total, 2);
    assert.equal(firstPayload.data.meta.totalPages, 2);
    assert.equal(firstPayload.data.meta.hasNext, true);

    const second = await request(
      `/api/listings?q=${q}&category=${category.slug}&condition=used&minPrice=10000&maxPrice=30000&location=Dhaka&sort=price_asc&page=2&limit=1`,
    );
    assert.equal(second.status, 200);
    const secondPayload = await second.json();
    assert.equal(secondPayload.data.items.length, 1);
    assert.equal(secondPayload.data.items[0].id, String(listings[1]._id));
    assert.equal(secondPayload.data.meta.hasPrev, true);
    assert.equal(secondPayload.data.meta.hasNext, false);
  });

  await t.test("approved seller can submit a pending listing but buyer cannot", async () => {
    const body = {
      title: `Bechedaw test seller listing ${runId.slice(0, 8)}`,
      description: "This seller listing is long enough to pass validation and appear only after moderator approval.",
      categoryId: String(category._id),
      condition: "used",
      price: "1500.00",
      location: "Dhaka, Bangladesh",
      images: ["https://example.com/seller-test-listing.jpg"],
    };
    const denied = await request("/api/seller/listings", { user: users.buyer, method: "POST", body });
    assert.equal(denied.status, 403);

    const created = await request("/api/seller/listings", { user: users.seller, method: "POST", body });
    assert.equal(created.status, 201);
    const listing = (await created.json()).data.listing;
    assert.equal(listing.status, "pending");
    assert.equal(listing.sellerId, String(users.seller._id));
    await db.collection("listings").updateOne({ _id: new ObjectId(listing.id) }, { $set: { testRunId: runId } });

    const publicLookup = await request(`/api/listings/${listing.id}`);
    assert.equal(publicLookup.status, 404);
  });

  await t.test("wishlist add is owner-scoped and duplicate-safe", async () => {
    const listingId = String(listings[0]._id);
    const added = await request(`/api/wishlist/${listingId}`, { user: users.buyer, method: "POST", body: {} });
    assert.equal(added.status, 201);
    assert.equal((await added.json()).data.added, true);

    const duplicate = await request(`/api/wishlist/${listingId}`, { user: users.buyer, method: "POST", body: {} });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).data.added, false);

    const ownWishlist = await request("/api/wishlist", { user: users.buyer });
    assert.equal((await ownWishlist.json()).data.count, 1);
    const otherWishlist = await request("/api/wishlist", { user: users.seller });
    assert.equal((await otherWishlist.json()).data.count, 0);
  });
});
