import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { productionEnvironmentErrors } from "../src/config/env.js";

const validProductionEnv = {
  NODE_ENV: "production",
  MONGODB_URI: "mongodb+srv://cluster.example.test/bechedaw",
  MONGODB_DB_NAME: "bechedaw",
  BETTER_AUTH_URL: "https://shop.example.test",
  CLIENT_URL: "https://shop.example.test",
  CORS_ORIGINS: "https://shop.example.test",
  JWT_AUDIENCE: "bechedaw-api",
};

test("production environment accepts explicit HTTPS auth/CORS origins and Mongo database settings", () => {
  assert.deepEqual(productionEnvironmentErrors(validProductionEnv), []);
  assert.deepEqual(
    productionEnvironmentErrors({
      ...validProductionEnv,
      MONGODB_URI: "mongodb://user:pass@node1.example.test:27017,node2.example.test:27017/bechedaw?replicaSet=rs0",
    }),
    [],
  );
});

test("production environment rejects missing settings and unsafe localhost origins", () => {
  const errors = productionEnvironmentErrors({
    ...validProductionEnv,
    MONGODB_DB_NAME: "",
    BETTER_AUTH_URL: "http://localhost:3000",
    CLIENT_URL: "https://other.example.test",
    JWT_AUDIENCE: "",
    CORS_ORIGINS: "*",
  });

  assert.ok(errors.some((error) => error.includes("MONGODB_DB_NAME")));
  assert.ok(errors.some((error) => error.includes("public HTTPS origin")));
  assert.ok(errors.some((error) => error.includes("JWT_AUDIENCE")));
  assert.ok(errors.some((error) => error.includes("include CLIENT_URL")));

  const mismatchErrors = productionEnvironmentErrors({
    ...validProductionEnv,
    BETTER_AUTH_URL: "https://auth.example.test",
  });
  assert.ok(mismatchErrors.some((error) => error.includes("BETTER_AUTH_URL and CLIENT_URL must match")));
});

test("development and test environments retain local defaults", () => {
  assert.deepEqual(productionEnvironmentErrors({ NODE_ENV: "development" }), []);
  assert.deepEqual(productionEnvironmentErrors({ NODE_ENV: "test" }), []);
});

test("health responses include the API security header baseline", async () => {
  process.env.NODE_ENV = "test";
  const { createApp } = await import("../src/app.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    assert.equal(response.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  } finally {
    server.close();
    await once(server, "close");
  }
});
