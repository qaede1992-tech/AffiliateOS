import assert from "node:assert/strict";
import Fastify from "fastify";
import test from "node:test";
import type { Services } from "../src/domain/container.js";
import { ProductMediaDeletionBlockedError } from "../src/domain/product-media-ingestion.js";
import { registerResourceRoutes } from "../src/http/routes.js";

async function makeApp(services: Partial<Services>) {
  const app = Fastify();
  app.decorateRequest("auth", null);
  app.addHook("onRequest", async (request) => {
    const role = request.headers["x-test-role"];
    if (role === "admin" || role === "operator" || role === "viewer") {
      request.auth = { operatorId: "route-test-operator", role };
    }
  });
  registerResourceRoutes(app, services as Services);
  await app.ready();
  return app;
}

const path = "/api/v1/products/00000000-0000-4000-8000-000000000001/media-assets/00000000-0000-4000-8000-000000000002";

test("product media deletion route requires admin and fails closed when deletion services are unavailable", async () => {
  const app = await makeApp({});
  try {
    const anonymous = await app.inject({ method: "DELETE", url: path, payload: { reason: "route integration test" } });
    assert.equal(anonymous.statusCode, 403);
    const operator = await app.inject({
      method: "DELETE", url: path, headers: { "x-test-role": "operator" },
      payload: { reason: "route integration test" }
    });
    assert.equal(operator.statusCode, 403);
    const admin = await app.inject({
      method: "DELETE", url: path, headers: { "x-test-role": "admin" },
      payload: { reason: "route integration test" }
    });
    assert.equal(admin.statusCode, 503);
    assert.equal(admin.json().error, "PRODUCT_MEDIA_DELETION_UNAVAILABLE");
  } finally {
    await app.close();
  }
});

test("product media deletion route maps active-reference conflicts to HTTP 409 for admins", async () => {
  const app = await makeApp({
    productMediaAssets: {
      requestDeletion: async () => { throw new ProductMediaDeletionBlockedError("ACTIVE_PUBLICATION_RESERVATION"); }
    } as unknown as Services["productMediaAssets"],
    productMediaDeletionCleanup: () => undefined
  });
  try {
    const response = await app.inject({
      method: "DELETE", url: path, headers: { "x-test-role": "admin" },
      payload: { reason: "route integration test" }
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, "PRODUCT_MEDIA_DELETION_BLOCKED");
    assert.equal(response.json().code, "ACTIVE_PUBLICATION_RESERVATION");
  } finally {
    await app.close();
  }
});
