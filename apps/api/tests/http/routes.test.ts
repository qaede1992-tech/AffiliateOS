import assert from "node:assert/strict";
import test from "node:test";
import { createApp, configuredCorsOrigin } from "../../src/app.js";
import { createInMemoryServices } from "../../src/domain/container.js";
import type { ProductMediaAssetRepository } from "../../src/domain/product-media-ingestion.js";
import { buildProductMediaIdentitySnapshot, hashProductMediaIdentitySnapshot } from "../../src/domain/product-media-identity-snapshot.js";

test("configured CORS origin rejects an unset production origin", () => {
  const previous = process.env.API_CORS_ORIGIN;
  delete process.env.API_CORS_ORIGIN;

  try {
    assert.throws(() => configuredCorsOrigin(true), /API_CORS_ORIGIN must be configured in production/);
  } finally {
    if (previous === undefined) delete process.env.API_CORS_ORIGIN;
    else process.env.API_CORS_ORIGIN = previous;
  }
});

test("configured CORS origin keeps the development fallback outside production", () => {
  const previous = process.env.API_CORS_ORIGIN;
  delete process.env.API_CORS_ORIGIN;

  try {
    assert.equal(configuredCorsOrigin(false), "http://localhost:5173");
  } finally {
    if (previous === undefined) delete process.env.API_CORS_ORIGIN;
    else process.env.API_CORS_ORIGIN = previous;
  }
});

test("configured CORS origin accepts an explicit production origin", () => {
  const previous = process.env.API_CORS_ORIGIN;
  process.env.API_CORS_ORIGIN = "https://app.example.com";

  try {
    assert.equal(configuredCorsOrigin(true), "https://app.example.com");
  } finally {
    if (previous === undefined) delete process.env.API_CORS_ORIGIN;
    else process.env.API_CORS_ORIGIN = previous;
  }
});

test("GET /r/:code is public and returns a tracking-link error without authentication", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "GET",
    url: "/r/missing-tracking-code",
  });

  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "TRACKING_LINK_NOT_FOUND");

  await app.close();
});

test("GET / is a public liveness endpoint for deployment probes", async () => {
  const app = createApp(undefined, {
    auth: { enabled: true, token: "test-api-token", operatorId: "operator-test", role: "operator" },
  });

  const response = await app.inject({ method: "GET", url: "/" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: "ok", service: "affiliateos-api" });

  await app.close();
});

test("GET /api/v1/health returns health status and configured CORS origin", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "GET",
    url: "/api/v1/health",
    headers: { origin: "http://localhost:5173" },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
  assert.equal(response.json().status, "ok");

  await app.close();
});

test("GET /api/v1/health keeps the configured CORS origin for an untrusted request origin", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "GET",
    url: "/api/v1/health",
    headers: { origin: "https://untrusted.example" },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
  assert.notEqual(response.headers["access-control-allow-origin"], "https://untrusted.example");
  assert.equal(response.json().status, "ok");

  await app.close();
});

test("HTTP runtime rejects request bodies above the configured limit", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "x".repeat(1_050_000),
      email: "partner@example.com",
    },
  });

  assert.equal(response.statusCode, 413);

  await app.close();
});

test("POST /api/v1/affiliates creates an affiliate", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Test Partner",
      email: "partner@example.com",
    },
  });

  assert.equal(response.statusCode, 201);

  const body = response.json();

  assert.equal(body.name, "Test Partner");
  assert.equal(body.email, "partner@example.com");
  assert.ok(body.id);

  await app.close();
});

test("POST /api/v1/offers creates an offer", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Test Offer",
      status: "active",
      commissionRateBps: 1000,
    },
  });

  assert.equal(response.statusCode, 201);

  const body = response.json();

  assert.equal(body.name, "Test Offer");
  assert.equal(body.status, "active");
  assert.equal(body.commissionRateBps, 1000);
  assert.ok(body.id);

  await app.close();
});

test("POST /api/v1/conversions creates a conversion", async () => {
  const app = createApp();

  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Conversion Partner",
      email: "conversion@example.com",
    },
  });

  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Conversion Offer",
      status: "active",
      commissionRateBps: 1250,
    },
  });

  assert.equal(offerResponse.statusCode, 201);
  const offer = offerResponse.json();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: affiliate.id,
      offerId: offer.id,
      amountCents: 10000,
      occurredAt: "2026-01-02T00:00:00.000Z",
    },
  });

  assert.equal(response.statusCode, 201);

  const body = response.json();

  assert.equal(body.affiliateId, affiliate.id);
  assert.equal(body.offerId, offer.id);
  assert.equal(body.amountCents, 10000);
  assert.equal(body.status, "pending");
  assert.ok(body.id);

  await app.close();
});

test("POST /api/v1/conversions creates a pending commission", async () => {
  const app = createApp();

  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Commission Partner",
      email: "commission@example.com",
    },
  });

  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Commission Offer",
      status: "active",
      commissionRateBps: 1250,
    },
  });

  assert.equal(offerResponse.statusCode, 201);
  const offer = offerResponse.json();

  const conversionResponse = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: affiliate.id,
      offerId: offer.id,
      amountCents: 10000,
    },
  });

  assert.equal(conversionResponse.statusCode, 201);
  const conversion = conversionResponse.json();

  const commissionsResponse = await app.inject({
    method: "GET",
    url: "/api/v1/commissions",
  });

  assert.equal(commissionsResponse.statusCode, 200);

  const commissionsBody = commissionsResponse.json();

  assert.ok(Array.isArray(commissionsBody.data));

  const commission = commissionsBody.data.find(
    (item: {
      conversionId: string;
    }) => item.conversionId === conversion.id,
  );

  assert.ok(commission);
  assert.equal(commission.affiliateId, affiliate.id);
  assert.equal(commission.amountCents, 1250);
  assert.equal(commission.status, "pending");

  await app.close();
});

test("POST /api/v1/conversions rejects a missing affiliate", async () => {
  const app = createApp();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Test Offer Missing Affiliate",
      status: "active",
      commissionRateBps: 1250,
    },
  });

  assert.equal(offerResponse.statusCode, 201);

  const offer = offerResponse.json();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: "11111111-1111-4111-8111-111111111111",
      offerId: offer.id,
      amountCents: 10000,
    },
  });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    error: "AFFILIATE_NOT_FOUND",
    message: "The affiliate does not exist.",
  });

  await app.close();
});

test("POST /api/v1/conversions preserves affiliateOfferId for commission selection", async () => {
  const app = createApp();

  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Affiliate Offer Partner",
      email: "affiliate-offer@example.com",
    },
  });

  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Affiliate Offer Conversion",
      status: "active",
      commissionRateBps: 0,
    },
  });

  assert.equal(offerResponse.statusCode, 201);
  const offer = offerResponse.json();

  const affiliateOfferId = "11111111-1111-4111-8111-111111111111";
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: affiliate.id,
      offerId: offer.id,
      affiliateOfferId,
      amountCents: 6900000,
    },
  });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    error: "AFFILIATE_OFFER_NOT_FOUND",
    message: "The affiliate offer does not exist.",
  });

  await app.close();
});

test("POST /api/v1/conversions rejects an inactive offer", async () => {
  const app = createApp();

  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Inactive Offer Affiliate",
      email: "inactive-offer@example.com",
    },
  });

  assert.equal(affiliateResponse.statusCode, 201);

  const affiliate = affiliateResponse.json();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Inactive Test Offer",
      status: "inactive",
      commissionRateBps: 1250,
    },
  });

  assert.equal(offerResponse.statusCode, 201);

  const offer = offerResponse.json();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: affiliate.id,
      offerId: offer.id,
      amountCents: 10000,
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    error: "OFFER_NOT_ACTIVE",
    message: "Conversions require an active offer.",
  });

  await app.close();
});

test("POST /api/v1/conversions rejects an amount beyond the database integer range", async () => {
  const app = createApp();

  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "Bounded Amount Affiliate",
      email: "bounded-amount@example.com",
    },
  });

  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();

  const offerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/offers",
    payload: {
      name: "Bounded Amount Offer",
      status: "active",
      commissionRateBps: 1250,
    },
  });

  assert.equal(offerResponse.statusCode, 201);
  const offer = offerResponse.json();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/conversions",
    payload: {
      affiliateId: affiliate.id,
      offerId: offer.id,
      amountCents: 2147483648,
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    error: "VALIDATION_ERROR",
    message: "The request body is invalid.",
  });

  await app.close();
});

test("POST /api/v1/affiliates rejects an invalid payload", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: {
      name: "",
      email: "not-an-email",
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    error: "VALIDATION_ERROR",
    message: "The request body is invalid.",
  });

  await app.close();
});

test("OAuth callback is reachable without a bearer token so external providers can complete the redirect", async () => {
  const app = createApp();

  const response = await app.inject({
    method: "GET",
    url: "/api/v1/social-accounts/oauth/callback?code=test&state=00000000-0000-4000-8000-000000000000.instagram",
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "INVALID_SOCIAL_OAUTH_STATE");

  await app.close();
});


test("GET /api/v1/autonomous/runs exposes operator recovery state", async () => {
  const { createInMemoryServices } = await import("../../src/domain/container.js");
  const services = createInMemoryServices();
  const app = createApp(services);
  const run = await services.autonomousRuns.accept({ idempotencyKey: "operator-list-accepted", productId: "11111111-1111-4111-8111-111111111111", offerId: "22222222-2222-4222-8222-222222222222" });
  await services.autonomousRuns.transition(run.id, "processing");
  await services.autonomousRuns.transition(run.id, "failed", { error: "temporary failure" });
  const response = await app.inject({ method: "GET", url: "/api/v1/autonomous/runs?status=failed&limit=10" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().data.length, 1);
  assert.equal(response.json().data[0].id, run.id);
  await app.close();
});

test("GET /api/v1/autonomous/runs/:runId returns 404 for an unknown run", async () => {
  const app = createApp();
  const response = await app.inject({ method: "GET", url: "/api/v1/autonomous/runs/33333333-3333-4333-8333-333333333333" });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "AUTONOMOUS_RUN_NOT_FOUND");
  await app.close();
});

test("POST /api/v1/autonomous/runs/:runId/retry resets a failed run for operator recovery", async () => {
  const { createInMemoryServices } = await import("../../src/domain/container.js");
  const services = createInMemoryServices();
  const app = createApp(services);
  const idempotencyKey = "manual-recovery-http-test";
  const accepted = await services.autonomousRuns.accept({
    idempotencyKey,
    productId: "11111111-1111-4111-8111-111111111111",
    offerId: "22222222-2222-4222-8222-222222222222",
  });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await services.autonomousRuns.transition(accepted.id, "processing");
    await services.autonomousRuns.transition(accepted.id, "failed", { error: "temporary failure" });
  }
  const exhausted = await services.autonomousRuns.findById(accepted.id);
  assert.equal(exhausted?.attemptCount, 8);
  assert.equal(exhausted?.status, "failed");
  const response = await app.inject({ method: "POST", url: `/api/v1/autonomous/runs/${accepted.id}/retry` });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.id, accepted.id);
  assert.equal(body.idempotencyKey, idempotencyKey);
  assert.equal(body.status, "failed");
  assert.equal(body.attemptCount, 0);
  assert.equal(body.nextAttemptAt, undefined);
  assert.equal(body.lastError, undefined);
  await app.close();
});

test("POST /api/v1/autonomous/runs/:runId/retry rejects an unknown run", async () => {
  const app = createApp();
  const response = await app.inject({ method: "POST", url: "/api/v1/autonomous/runs/33333333-3333-4333-8333-333333333333/retry" });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "AUTONOMOUS_RUN_NOT_FOUND");
  await app.close();
});


test("GET /api/v1/publishers/readiness requires an authorized operator", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();

  const publicApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const publicResponse = await publicApp.inject({
    method: "GET",
    url: "/api/v1/publishers/readiness",
  });
  assert.equal(publicResponse.statusCode, 401);
  await publicApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const operatorResponse = await operatorApp.inject({
    method: "GET",
    url: "/api/v1/publishers/readiness",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(operatorResponse.statusCode, 200);
  assert.ok(Array.isArray(operatorResponse.json().data));
  await operatorApp.close();
});

test("GET /api/v1/autonomous/health requires an authorized operator and exposes run/publisher health", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();

  const unauthorizedApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const unauthorized = await unauthorizedApp.inject({
    method: "GET",
    url: "/api/v1/autonomous/health",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(unauthorized.statusCode, 403);
  await unauthorizedApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const run = await services.autonomousRuns.accept({
    idempotencyKey: "health-test-run",
    productId: "11111111-1111-4111-8111-111111111111",
    offerId: "22222222-2222-4222-8222-222222222222",
  });
  await services.autonomousRuns.transition(run.id, "processing");
  await services.autonomousRuns.transition(run.id, "failed", { error: "health-test-failure" });

  const response = await operatorApp.inject({
    method: "GET",
    url: "/api/v1/autonomous/health",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.status, "disabled");
  assert.equal(body.scheduler.running, false);
  assert.equal(body.runs.accepted, 0);
  assert.equal(body.runs.processing, 0);
  assert.equal(body.runs.failed, 1);
  assert.equal(body.runs.recoverable, 0);
  assert.ok(Array.isArray(body.publishers));
  await operatorApp.close();
});

test("GET /api/v1/autonomous/status requires an authorized operator", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();

  const viewerApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const viewerResponse = await viewerApp.inject({
    method: "GET",
    url: "/api/v1/autonomous/status",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(viewerResponse.statusCode, 403);
  assert.equal(viewerResponse.json().error, "FORBIDDEN");
  await viewerApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const operatorResponse = await operatorApp.inject({
    method: "GET",
    url: "/api/v1/autonomous/status",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(operatorResponse.statusCode, 200);
  assert.equal(operatorResponse.json().active, false);
  await operatorApp.close();
});


test("GET /api/v1/social-accounts requires an authorized operator", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();

  const publicApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const publicResponse = await publicApp.inject({ method: "GET", url: "/api/v1/social-accounts" });
  assert.equal(publicResponse.statusCode, 401);
  await publicApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const operatorResponse = await operatorApp.inject({
    method: "GET",
    url: "/api/v1/social-accounts",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(operatorResponse.statusCode, 200);
  assert.ok(Array.isArray(operatorResponse.json().data));
  await operatorApp.close();
});


test("GET /api/v1/social-accounts/:socialAccountId requires an authorized operator", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();
  const account = await services.socialAccounts.create({
    platform: "instagram",
    accountReference: "instagram-account",
    credentialReference: "secret://social/instagram",
  });

  const publicApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const publicResponse = await publicApp.inject({
    method: "GET",
    url: `/api/v1/social-accounts/${account.id}`,
  });
  assert.equal(publicResponse.statusCode, 401);
  await publicApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const operatorResponse = await operatorApp.inject({
    method: "GET",
    url: `/api/v1/social-accounts/${account.id}`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(operatorResponse.statusCode, 200);
  assert.equal(operatorResponse.json().id, account.id);
  assert.equal("credentialReference" in operatorResponse.json(), false);
  assert.equal(operatorResponse.json().hasCredentialReference, true);
  await operatorApp.close();
});


test("GET /api/v1/autonomous/performance-index requires an authorized operator", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();

  const unauthenticatedApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "viewer", role: "viewer" },
  });
  const unauthenticated = await unauthenticatedApp.inject({ method: "GET", url: "/api/v1/autonomous/performance-index" });
  assert.equal(unauthenticated.statusCode, 401);
  await unauthenticatedApp.close();

  const operatorApp = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  const response = await operatorApp.inject({
    method: "GET",
    url: "/api/v1/autonomous/performance-index",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 200);
  assert.ok(Array.isArray((response.json() as { data: unknown[] }).data));
  await operatorApp.close();
});


test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv imports valid Shopee CSV rows", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "CSV Import Partner", email: "csv-import@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '123,"Produk CSV","37,5RB","10RB+","Toko Uji","4,5%","Rp1.500","https://shopee.co.id/product/1/123","https://s.shopee.co.id/abc123"',
  ].join("\n");
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "test-export.csv" },
  });
  assert.equal(response.statusCode, 201);
  const body = response.json();
  assert.equal(body.importedProducts, 1);
  assert.equal(body.importedOffers, 1);
  assert.equal(body.csv.rowsParsed, 1);
  assert.deepEqual(body.csv.errors, []);
  const productsResponse = await app.inject({ method: "GET", url: "/api/v1/products" });
  assert.equal(productsResponse.statusCode, 200);
  assert.equal(productsResponse.json().data.length, 1);
  assert.equal(productsResponse.json().data[0].externalProductId, "123");
  const offersResponse = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(offersResponse.statusCode, 200);
  assert.equal(offersResponse.json().data.length, 1);
  assert.equal(offersResponse.json().data[0].affiliateUrl, "https://s.shopee.co.id/abc123");
  assert.equal(offersResponse.json().data[0].commissionRateBps, 450);
  assert.equal(productsResponse.json().data[0].priceCents, 3750000);
  assert.equal(offersResponse.json().data[0].commissionAmountCents, 150000);
  await app.close();
});

test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv rejects commission above price before persisting anything", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "CSV Commission Guard", email: "csv-commission-guard@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '987,"Komisi Tidak Valid","10RB","12","Toko Uji","5%","Rp12.000","https://shopee.co.id/product/1/987","https://s.shopee.co.id/invalid987"',
  ].join("\n");
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "invalid-commission.csv" },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "INVALID_SHOPEE_AFFILIATE_CSV");
  assert.match(response.json().errors[0].message, /Komisi tidak boleh melebihi harga produk/);
  const products = await app.inject({ method: "GET", url: "/api/v1/products" });
  const offers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(products.json().data.length, 0);
  assert.equal(offers.json().data.length, 0);
  await app.close();
});

test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv rejects invalid CSV without importing rows", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "CSV Invalid Partner", email: "csv-invalid@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv: "ID Produk,Nama Produk\n123,Produk" },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "INVALID_SHOPEE_AFFILIATE_CSV");
  const productsResponse = await app.inject({ method: "GET", url: "/api/v1/products" });
  assert.equal(productsResponse.json().data.length, 0);
  const offersResponse = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(offersResponse.json().data.length, 0);
  await app.close();
});


test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv is idempotent for repeated files", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "CSV Idempotency Partner", email: "csv-idempotency@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '456,"Produk Idempoten","125RB","20","Toko Uji","5%","Rp2.000","https://shopee.co.id/product/1/456","https://s.shopee.co.id/idempotent456"',
  ].join("\n");
  const request = {
    method: "POST" as const,
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "repeat-export.csv" },
  };

  const firstImport = await app.inject(request);
  assert.equal(firstImport.statusCode, 201);
  const firstProducts = await app.inject({ method: "GET", url: "/api/v1/products" });
  const firstOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(firstProducts.json().data.length, 1);
  assert.equal(firstOffers.json().data.length, 1);
  const firstProductId = firstProducts.json().data[0].id;
  const firstOfferId = firstOffers.json().data[0].id;

  const secondImport = await app.inject(request);
  assert.equal(secondImport.statusCode, 201);
  const secondProducts = await app.inject({ method: "GET", url: "/api/v1/products" });
  const secondOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(secondProducts.json().data.length, 1, "re-import must not duplicate products");
  assert.equal(secondOffers.json().data.length, 1, "re-import must not duplicate affiliate offers");
  assert.equal(secondProducts.json().data[0].id, firstProductId, "re-import must retain product identity");
  assert.equal(secondOffers.json().data[0].id, firstOfferId, "re-import must retain offer identity");
  assert.equal(secondOffers.json().data[0].affiliateUrl, "https://s.shopee.co.id/idempotent456");
  await app.close();
});


test("CSV import reuses the canonical offer created by the JSON feed import", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "Cross Format Partner", email: "cross-format@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const productUrl = "https://shopee.co.id/product/1/456";
  const affiliateUrl = "https://s.shopee.co.id/crossformat456";

  const jsonImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import",
    payload: {
      affiliateId: affiliate.id,
      items: [{
        externalProductId: "456",
        name: "Produk Sama",
        priceCents: 12500000,
        currency: "IDR",
        productUrl,
        affiliateUrl,
        availability: "unknown",
        commissionRateBps: 500,
        commissionAmountCents: 200000,
      }],
    },
  });
  assert.equal(jsonImport.statusCode, 201);
  const initialOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(initialOffers.json().data.length, 1);
  const originalOfferId = initialOffers.json().data[0].id;
  assert.equal(initialOffers.json().data[0].externalOfferId, "feed:456");

  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '456,"Produk Sama","125RB","20","Toko Uji","5%","Rp2.000","https://shopee.co.id/product/1/456","https://s.shopee.co.id/crossformat456"',
  ].join("\n");
  const csvImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "cross-format.csv" },
  });
  assert.equal(csvImport.statusCode, 201);
  const finalProducts = await app.inject({ method: "GET", url: "/api/v1/products" });
  const finalOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(finalProducts.json().data.length, 1, "cross-format import must not duplicate products");
  assert.equal(finalOffers.json().data.length, 1, "cross-format import must not duplicate affiliate offers");
  assert.equal(finalOffers.json().data[0].id, originalOfferId, "cross-format import must retain offer identity");
  assert.equal(finalOffers.json().data[0].affiliateUrl, affiliateUrl);
  await app.close();
});

test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv creates a separate account for a different affiliate", async () => {
  const app = createApp();
  const firstAffiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "Original CSV Partner", email: "original-csv-partner@example.com" },
  });
  const secondAffiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "Different CSV Partner", email: "different-csv-partner@example.com" },
  });
  assert.equal(firstAffiliateResponse.statusCode, 201);
  assert.equal(secondAffiliateResponse.statusCode, 201);
  const firstAffiliate = firstAffiliateResponse.json();
  const secondAffiliate = secondAffiliateResponse.json();
  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '789,"Produk Kepemilikan","50RB","12","Toko Uji","4%","Rp1.000","https://shopee.co.id/product/1/789","https://s.shopee.co.id/owner789"',
  ].join("\n");

  const importFor = (affiliateId: string, sourceReference: string) => app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId, csv, sourceReference },
  });
  const firstImport = await importFor(firstAffiliate.id, "owner-export.csv");
  assert.equal(firstImport.statusCode, 201);

  const beforeOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(beforeOffers.json().data.length, 1);
  const originalOffer = beforeOffers.json().data[0];

  const secondImport = await importFor(secondAffiliate.id, "other-owner-export.csv");
  assert.equal(secondImport.statusCode, 201);

  const afterOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(afterOffers.json().data.length, 2);
  const retainedOriginal = afterOffers.json().data.find((offer: { id: string }) => offer.id === originalOffer.id);
  const newOffer = afterOffers.json().data.find((offer: { id: string }) => offer.id !== originalOffer.id);
  assert.deepEqual(retainedOriginal, originalOffer, "the original affiliate offer must remain unchanged");
  assert.ok(newOffer);
  assert.notEqual(newOffer.affiliateAccountId, originalOffer.affiliateAccountId, "the second affiliate must get a separate marketplace account");

  const verification = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers/verification" });
  assert.equal(verification.statusCode, 200);
  const verifiedOriginal = verification.json().data.find((offer: { id: string }) => offer.id === originalOffer.id);
  const verifiedNew = verification.json().data.find((offer: { id: string }) => offer.id === newOffer.id);
  assert.equal(verifiedOriginal.affiliateId, firstAffiliate.id);
  assert.equal(verifiedNew.affiliateId, secondAffiliate.id);
  await app.close();
});

test("POST /api/v1/marketplaces/shopee-affiliate-feed/import-csv returns 400 for malformed CSV quoting", async () => {
  const app = createApp();
  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '987,"Produk"ekstra,10RB,12,Toko,5%,Rp500,https://shopee.co.id/product/1/987,https://s.shopee.co.id/malformed987',
  ].join("\n");
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: "00000000-0000-4000-8000-000000000001", csv, sourceReference: "malformed.csv" },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "INVALID_SHOPEE_AFFILIATE_CSV");
  assert.match(response.json().message, /karakter setelah tanda kutip penutup/);
  const products = await app.inject({ method: "GET", url: "/api/v1/products" });
  const offers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(products.json().data.length, 0);
  assert.equal(offers.json().data.length, 0);
  await app.close();
});



test("CSV import adopts an existing legacy csv-prefixed offer instead of duplicating it", async () => {
  const app = createApp();
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "Legacy CSV Partner", email: "legacy-csv-partner@example.com" },
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();
  const productUrl = "https://shopee.co.id/product/1/456";
  const affiliateUrl = "https://s.shopee.co.id/legacy456";

  const legacyImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import",
    payload: {
      affiliateId: affiliate.id,
      items: [{
        externalProductId: "456",
        externalOfferId: "csv:456",
        name: "Produk Legacy",
        priceCents: 12500000,
        currency: "IDR",
        productUrl,
        affiliateUrl,
        availability: "unknown",
        commissionRateBps: 500,
        commissionAmountCents: 200000,
      }],
    },
  });
  assert.equal(legacyImport.statusCode, 201);
  const initialOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(initialOffers.json().data.length, 1);
  const legacyOfferId = initialOffers.json().data[0].id;

  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '456,"Produk Legacy","125RB","20","Toko Uji","5%","Rp2.000","https://shopee.co.id/product/1/456","https://s.shopee.co.id/legacy456"',
  ].join("\n");
  const csvImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "legacy-export.csv" },
  });
  assert.equal(csvImport.statusCode, 201);

  const finalProducts = await app.inject({ method: "GET", url: "/api/v1/products" });
  const finalOffers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
  assert.equal(finalProducts.json().data.length, 1);
  assert.equal(finalOffers.json().data.length, 1, "legacy offer must be reused, not duplicated");
  assert.equal(finalOffers.json().data[0].id, legacyOfferId);
  assert.equal(finalOffers.json().data[0].externalOfferId, "feed:456", "legacy identifier should be canonicalized");
  assert.equal(finalOffers.json().data[0].affiliateUrl, affiliateUrl);
  await app.close();
});


test("Shopee CSV import leaves both canonical and legacy Shopee offers intact", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Dual Offer Partner", email: "dual-offer@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();
    const productUrl = "https://shopee.co.id/product/1/987";
    const affiliateUrl = "https://s.shopee.co.id/abc987";
    const seed = await app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import",
      payload: {
        affiliateId: affiliate.id,
        items: [
          { externalProductId: "987", externalOfferId: "feed:987", name: "Produk Kanonis", priceCents: 3750000, currency: "IDR", productUrl, affiliateUrl, commissionRateBps: 450, commissionAmountCents: 150000, availability: "unknown" },
          { externalProductId: "987", externalOfferId: "csv:987", name: "Produk Legacy", priceCents: 3750000, currency: "IDR", productUrl, affiliateUrl, commissionRateBps: 450, commissionAmountCents: 150000, availability: "unknown" },
        ],
      },
    });
    assert.equal(seed.statusCode, 201);
    const before = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
    assert.equal(before.statusCode, 200);
    assert.equal(before.json().data.length, 2);
    const beforeByExternalId = new Map(before.json().data.map((offer: { externalOfferId: string; id: string }) => [offer.externalOfferId, offer.id]));

    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
      '"987","Produk Diperbarui","Rp37.500","10RB+","Toko Uji","4,5%","Rp1.500","https://shopee.co.id/product/1/987","https://s.shopee.co.id/abc987"',
    ].join("\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv },
    });
    assert.equal(imported.statusCode, 201);

    const after = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
    assert.equal(after.statusCode, 200);
    assert.equal(after.json().data.length, 2);
    const afterByExternalId = new Map(after.json().data.map((offer: { externalOfferId: string; id: string }) => [offer.externalOfferId, offer.id]));
    assert.equal(afterByExternalId.get("feed:987"), beforeByExternalId.get("feed:987"));
    assert.equal(afterByExternalId.get("csv:987"), beforeByExternalId.get("csv:987"));
  } finally {
    await app.close();
  }
});

test("GET TikTok creator info resolves the internal credential reference without exposing it", async () => {
  const token = "test-token-that-is-long-enough";
  const services = (await import("../../src/domain/container.js")).createInMemoryServices();
  const account = await services.socialAccounts.create({
    platform: "tiktok",
    accountReference: "tiktok-account",
    status: "active",
    credentialReference: "secret://social/tiktok",
  });
  let receivedCredentialReference: string | undefined;
  services.tiktokCreatorInfo.getCreatorInfo = async (providerAccount) => {
    receivedCredentialReference = providerAccount.credentialReference;
    return {
      creatorNickname: "Test creator",
      privacyLevelOptions: ["PUBLIC_TO_EVERYONE"],
      commentDisabled: false,
      duetDisabled: false,
      stitchDisabled: false,
      maxVideoPostDurationSec: 60,
      canPostMore: true,
    };
  };
  const app = createApp(services, {
    auth: { enabled: true, token, operatorId: "operator", role: "operator" },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/social-accounts/${account.id}/tiktok/creator-info`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(receivedCredentialReference, "secret://social/tiktok");
    assert.deepEqual(response.json().privacyLevelOptions, ["PUBLIC_TO_EVERYONE"]);
    assert.equal(JSON.stringify(response.json()).includes("secret://social/tiktok"), false);
  } finally {
    await app.close();
  }
});


test("successful Shopee feed and CSV imports trigger one autonomous cycle each", async () => {
  const services = createInMemoryServices();
  let triggerCalls = 0;
  services.autonomousScheduler.trigger = async () => {
    triggerCalls += 1;
    return undefined;
  };
  const app = createApp(services);
  const affiliateResponse = await app.inject({
    method: "POST",
    url: "/api/v1/affiliates",
    payload: { name: "Demand Trigger Partner", email: "demand-trigger@example.com" }
  });
  assert.equal(affiliateResponse.statusCode, 201);
  const affiliate = affiliateResponse.json();

  const feedImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import",
    payload: {
      affiliateId: affiliate.id,
      items: [{
        externalProductId: "demand-trigger-101",
        externalOfferId: "feed:demand-trigger-101",
        name: "Produk Pemicu Feed",
        priceCents: 100000,
        currency: "IDR",
        productUrl: "https://shopee.co.id/product/1/101",
        affiliateUrl: "https://s.shopee.co.id/demand101",
        availability: "unknown",
        commissionRateBps: 500
      }]
    }
  });
  assert.equal(feedImport.statusCode, 201);
  assert.equal(feedImport.json().importedProducts, 1);
  assert.equal(feedImport.json().importedOffers, 1);
  assert.equal(triggerCalls, 1);

  const csv = [
    "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
    '102,"Produk Pemicu CSV","10RB","12","Toko Uji","5%","Rp500","https://shopee.co.id/product/1/102","https://s.shopee.co.id/demand102"'
  ].join("\n");
  const csvImport = await app.inject({
    method: "POST",
    url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
    payload: { affiliateId: affiliate.id, csv, sourceReference: "demand-trigger.csv" }
  });
  assert.equal(csvImport.statusCode, 201);
  assert.equal(csvImport.json().importedProducts, 1);
  assert.equal(csvImport.json().importedOffers, 1);
  assert.equal(triggerCalls, 2);
  await app.close();
});

test("rights metadata changes do not trigger autonomous evaluation", async () => {
  const services = createInMemoryServices();
  let triggerCalls = 0;
  services.autonomousScheduler.trigger = async () => {
    triggerCalls += 1;
    return undefined;
  };
  const productIdentitySnapshot = buildProductMediaIdentitySnapshot({
    productName: "Verified product",
    externalProductId: "external-verified-product",
    discoverySignals: null
  });
  const productIdentitySnapshotHash = hashProductMediaIdentitySnapshot(productIdentitySnapshot);
  services.productMediaAssets = {
    reviewRights: async (assetId: string, productId: string, input: { status: "verified" | "revoked" }) => ({
      id: assetId,
      productId,
      rightsStatus: input.status,
      rightsBasis: input.status === "verified" ? "user_owned" : null,
      rightsEvidenceUrl: input.status === "verified" ? "https://example.com/rights-proof" : null,
      rightsVerifiedAt: input.status === "verified" ? new Date().toISOString() : null,
      sourcePublisher: input.status === "verified" ? "Product owner" : null,
      identityStatus: "verified",
      identityReviewedBy: "admin-test",
      identityReviewedAt: new Date().toISOString(),
      identityReviewReason: "Compared against the current product identity record.",
      productIdentitySnapshot,
      productIdentitySnapshotHash
    }),
    getCurrentProductIdentitySnapshot: async () => ({
      snapshot: productIdentitySnapshot,
      hash: productIdentitySnapshotHash
    })
  } as never;
  const app = createApp(services, {
    auth: { enabled: true, token: "media-rights-test-token", operatorId: "admin-test", role: "admin" }
  });
  const headers = { authorization: "Bearer media-rights-test-token" };
  const productId = "00000000-0000-4000-8000-000000000101";
  const assetId = "00000000-0000-4000-8000-000000000102";

  const verified = await app.inject({
    method: "PATCH",
    url: `/api/v1/products/${productId}/media-assets/${assetId}/rights`,
    headers,
    payload: {
      status: "verified",
      rightsBasis: "user_owned",
      rightsEvidenceUrl: "https://example.com/rights-proof",
      sourcePublisher: "Product owner",
      reason: "The product owner confirmed permission to use this media."
    }
  });
  assert.equal(verified.statusCode, 200);
  assert.equal(triggerCalls, 0);

  const revoked = await app.inject({
    method: "PATCH",
    url: `/api/v1/products/${productId}/media-assets/${assetId}/rights`,
    headers,
    payload: { status: "revoked", reason: "The media permission has been withdrawn." }
  });
  assert.equal(revoked.statusCode, 200);
  assert.equal(triggerCalls, 0);
  await app.close();
});



test("product media identity review is admin-only, audited, and triggers evaluation only after verification", async () => {
  const services = createInMemoryServices();
  const productId = "00000000-0000-4000-8000-000000000201";
  const assetId = "00000000-0000-4000-8000-000000000202";
  const asset = {
    id: assetId,
    productId,
    kind: "image",
    bucket: "affiliate-media",
    objectKey: `products/${productId}/openverse-image.jpg`,
    mimeType: "image/jpeg",
    byteSize: 2048,
    sha256: "b".repeat(64),
    sourceUrl: "https://images.openverse.org/example-image.jpg",
    sourceProvider: "openverse",
    sourcePublisher: "Openverse contributor",
    rightsStatus: "unverified",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    identityStatus: "pending",
    createdAt: new Date().toISOString()
  };
  const audit = {
    id: "identity-audit-1",
    assetId,
    productId,
    actorId: "admin-reviewer",
    actorRole: "admin",
    action: "verify",
    reason: "Compared with the product listing; visual identity matches.",
    previousIdentityStatus: "pending",
    newIdentityStatus: "verified",
    createdAt: new Date().toISOString()
  };
  let capturedReview: { actorId: string; actorRole: string; status: string; reason: string } | undefined;
  let triggerCalls = 0;
  services.autonomousScheduler.trigger = async () => {
    triggerCalls += 1;
    return undefined;
  };
  services.productMediaAssets = {
    listByProduct: async () => [asset],
    reviewIdentity: async (_assetId: string, _productId: string, input: { actorId: string; actorRole: "admin"; status: "verified" | "rejected"; reason: string }) => {
      capturedReview = input;
      return { ...asset, identityStatus: input.status, identityReviewedBy: input.actorId,
        identityReviewedAt: new Date().toISOString(), identityReviewReason: input.reason };
    },
    listIdentityAudits: async () => [audit]
  } as never;

  const app = createApp(services, {
    auth: { enabled: true, token: "identity-review-test-token", operatorId: "admin-reviewer", role: "admin" }
  });
  const adminHeaders = { authorization: "Bearer identity-review-test-token" };
  try {
    const unauthenticated = await app.inject({
      method: "PATCH",
      url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-review`,
      payload: { status: "verified", reason: "Identity matches the product listing." }
    });
    assert.equal(unauthenticated.statusCode, 401);

    const nonAdminApp = createApp(services, {
      auth: { enabled: true, token: "identity-review-operator-token", operatorId: "operator-reviewer", role: "operator" }
    });
    try {
      const forbidden = await nonAdminApp.inject({
        method: "GET",
        url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-audits`,
        headers: { authorization: "Bearer identity-review-operator-token" }
      });
      assert.equal(forbidden.statusCode, 403);
    } finally {
      await nonAdminApp.close();
    }

    const reviewed = await app.inject({
      method: "PATCH",
      url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-review`,
      headers: adminHeaders,
      payload: { status: "verified", reason: "Compared with the product listing; visual identity matches." }
    });
    assert.equal(reviewed.statusCode, 200);
    assert.equal(reviewed.json().identityStatus, "verified");
    assert.deepEqual(capturedReview, {
      actorId: "admin-reviewer",
      actorRole: "admin",
      status: "verified",
      reason: "Compared with the product listing; visual identity matches."
    });
    assert.equal(triggerCalls, 0, "identity approval alone must not wake the scheduler while rights remain unverified");

    const history = await app.inject({
      method: "GET",
      url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-audits`,
      headers: adminHeaders
    });
    assert.equal(history.statusCode, 200);
    assert.equal(history.json().data[0].actorId, "admin-reviewer");
    assert.equal(history.json().data[0].action, "verify");
  } finally {
    await app.close();
  }
});

test("identity review wakes scheduler only when both gates and current snapshot match", async () => {
  const services = createInMemoryServices();
  const productId = "00000000-0000-4000-8000-000000000301";
  const assetId = "00000000-0000-4000-8000-000000000302";
  const productIdentitySnapshot = buildProductMediaIdentitySnapshot({
    productName: "Verified product",
    externalProductId: "external-verified-product",
    discoverySignals: null
  });
  const productIdentitySnapshotHash = hashProductMediaIdentitySnapshot(productIdentitySnapshot);
  let currentHash = "stale-snapshot-hash";
  let triggerCalls = 0;
  services.autonomousScheduler.trigger = async () => {
    triggerCalls += 1;
    return undefined;
  };
  services.productMediaAssets = {
    listByProduct: async () => [{ id: assetId, productId }],
    reviewIdentity: async (_assetId: string, _productId: string, input: { actorId: string; status: "verified" | "rejected"; reason: string }) => ({
      id: assetId,
      productId,
      rightsStatus: "verified",
      rightsBasis: "user_owned",
      rightsEvidenceUrl: "https://example.com/rights-proof",
      rightsVerifiedAt: new Date().toISOString(),
      sourcePublisher: "Product owner",
      identityStatus: input.status,
      identityReviewedBy: input.actorId,
      identityReviewedAt: new Date().toISOString(),
      identityReviewReason: input.reason,
      productIdentitySnapshot,
      productIdentitySnapshotHash
    }),
    getCurrentProductIdentitySnapshot: async () => ({
      snapshot: productIdentitySnapshot,
      hash: currentHash
    })
  } as never;
  const app = createApp(services, {
    auth: { enabled: true, token: "identity-both-gates-test-token", operatorId: "admin-reviewer", role: "admin" }
  });
  try {
    const request = () => app.inject({
      method: "PATCH",
      url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-review`,
      headers: { authorization: "Bearer identity-both-gates-test-token" },
      payload: { status: "verified", reason: "Matched against the current product identity and variant record." }
    });
    const stale = await request();
    assert.equal(stale.statusCode, 200);
    assert.equal(triggerCalls, 0, "a stale current-product snapshot must not wake the scheduler");

    currentHash = productIdentitySnapshotHash;
    const current = await request();
    assert.equal(current.statusCode, 200);
    assert.equal(triggerCalls, 1, "both verified gates with a matching current snapshot may wake the scheduler");
  } finally {
    await app.close();
  }
});

test("identity verification rejects AI illustrations and template-rendered videos at the API boundary", async () => {
  for (const sourceProvider of ["openai", "affiliateos-illustrative-renderer"] as const) {
    const services = createInMemoryServices();
    const productId = "00000000-0000-4000-8000-000000000411";
    const assetId = "00000000-0000-4000-8000-000000000412";
    let reviewCalled = false;
    services.productMediaAssets = {
      listByProduct: async () => [{ id: assetId, productId, sourceProvider }],
      reviewIdentity: async () => { reviewCalled = true; throw new Error("must not review generated decorative media"); }
    } as never;
    const app = createApp(services, {
      auth: { enabled: true, token: "generated-media-identity-test-token", operatorId: "admin-reviewer", role: "admin" }
    });
    try {
      const response = await app.inject({
        method: "PATCH",
        url: `/api/v1/products/${productId}/media-assets/${assetId}/identity-review`,
        headers: { authorization: "Bearer generated-media-identity-test-token" },
        payload: { status: "verified", reason: "Attempt to verify a generated decorative asset." }
      });
      assert.equal(response.statusCode, 422);
      assert.equal(response.json().error, "PRODUCT_MEDIA_IDENTITY_NOT_VERIFIABLE");
      assert.equal(reviewCalled, false);
    } finally {
      await app.close();
    }
  }
});

test("GET /api/v1/public/shop exposes product media only with current verified rights", async () => {
  const services = createInMemoryServices();
  const now = new Date().toISOString();
  const products = [
    {
      id: "product-with-verified-media", referenceNumber: 1, marketplaceId: "marketplace-test",
      externalProductId: "external-1", name: "Verified media", category: "Test",
      priceCents: 10000, currency: "IDR", ratingMilli: 5000, reviewCount: 10, soldCount: 20,
      imageUrl: "https://cdn.example.com/product.jpg", videoUrl: "https://cdn.example.com/product.mp4",
      productUrl: "https://shop.example.com/product/1", status: "active" as const,
      createdAt: now, updatedAt: now
    },
    {
      id: "product-with-unverified-media", referenceNumber: 2, marketplaceId: "marketplace-test",
      externalProductId: "external-2", name: "Unverified media", category: "Test",
      priceCents: 20000, currency: "IDR", ratingMilli: 4900, reviewCount: 5, soldCount: 8,
      imageUrl: "https://cdn.example.com/unverified.jpg", videoUrl: "https://cdn.example.com/unverified.mp4",
      productUrl: "https://shop.example.com/product/2", status: "active" as const,
      createdAt: now, updatedAt: now
    },
    {
      id: "product-with-private-media", referenceNumber: 3, marketplaceId: "marketplace-test",
      externalProductId: "external-3", name: "Private media", category: "Test",
      priceCents: 30000, currency: "IDR", ratingMilli: 4800, reviewCount: 3, soldCount: 4,
      imageUrl: "https://127.0.0.1/private.jpg", videoUrl: "https://media.local/private.mp4",
      productUrl: "https://shop.example.com/product/3", status: "active" as const,
      createdAt: now, updatedAt: now
    },
    {
      id: "product-with-special-use-media", referenceNumber: 4, marketplaceId: "marketplace-test",
      externalProductId: "external-4", name: "Special-use media", category: "Test",
      priceCents: 40000, currency: "IDR", ratingMilli: 4700, reviewCount: 2, soldCount: 3,
      imageUrl: "https://cdn.example/media.jpg", videoUrl: "https://cdn.onion/media.mp4",
      productUrl: "https://shop.example.com/product/4", status: "active" as const,
      createdAt: now, updatedAt: now
    },
    {
      id: "product-with-pending-identity", referenceNumber: 5, marketplaceId: "marketplace-test",
      externalProductId: "external-5", name: "Pending identity", category: "Test",
      priceCents: 50000, currency: "IDR", ratingMilli: 4600, reviewCount: 1, soldCount: 2,
      imageUrl: "https://cdn.example.com/pending-identity.jpg",
      productUrl: "https://shop.example.com/product/5", status: "active" as const,
      createdAt: now, updatedAt: now
    },
    {
      id: "product-with-rejected-identity", referenceNumber: 6, marketplaceId: "marketplace-test",
      externalProductId: "external-6", name: "Rejected identity", category: "Test",
      priceCents: 60000, currency: "IDR", ratingMilli: 4500, reviewCount: 1, soldCount: 1,
      imageUrl: "https://cdn.example.com/rejected-identity.jpg",
      productUrl: "https://shop.example.com/product/6", status: "active" as const,
      createdAt: now, updatedAt: now
    }
  ];
  const offers = products.map((product, index) => ({
    id: `offer-${product.id}`, productId: product.id, status: "active",
    affiliateLinkStatus: "active", affiliateUrl: `https://affiliate.example.com/${index}`,
    priceCents: product.priceCents, currency: product.currency
  }));
  const trackingLinks = offers.map((offer, index) => ({
    id: `tracking-${index}`, affiliateOfferId: offer.id, status: "active",
    destinationUrl: offer.affiliateUrl, code: `track-${index}`
  }));
  const verifiedAt = new Date(Date.now() - 60_000).toISOString();
  const identitySnapshotFor = (productId: string) => {
    const product = products.find((item) => item.id === productId)!;
    return buildProductMediaIdentitySnapshot({
      productName: product.name,
      externalProductId: product.externalProductId,
      discoverySignals: null
    });
  };
  const mediaAsset = (
    id: string, productId: string, kind: "image" | "video", sourceUrl: string, verified: boolean,
    identityStatus: "not_required" | "pending" | "verified" | "rejected" = "not_required"
  ) => {
    const snapshot = identityStatus === "verified" ? identitySnapshotFor(productId) : null;
    return {
    id, productId, kind, bucket: "affiliate-media", objectKey: `products/${productId}/${id}.bin`,
    mimeType: kind === "image" ? "image/jpeg" : "video/mp4", byteSize: 1024, sha256: "a".repeat(64),
    sourceUrl, sourcePublisher: verified ? "Product owner" : null,
    rightsStatus: verified ? "verified" : "unverified",
    rightsBasis: verified ? "user_owned" : null,
    rightsEvidenceUrl: verified ? "https://rights.example.com/evidence" : null,
    rightsVerifiedAt: verified ? verifiedAt : null, identityStatus, createdAt: verifiedAt,
    ...(identityStatus === "verified" ? {
      identityReviewedBy: "test-reviewer",
      identityReviewedAt: verifiedAt,
      identityReviewReason: "Fixture product identity checked against the linked listing.",
      productIdentitySnapshot: snapshot,
      productIdentitySnapshotHash: snapshot ? hashProductMediaIdentitySnapshot(snapshot) : null
    } : {})
  };
  };
  let mediaLookupCalls = 0;
  services.marketplace.listProducts = async () => products;
  services.marketplace.listAffiliateOffers = async () => offers as never;
  services.tracking.list = async () => trackingLinks as never;
  services.productMediaAssets = {
    listByProducts: async (productIds: string[]) => {
      mediaLookupCalls += 1;
      assert.deepEqual(productIds, products.map((product) => product.id));
      return [
        mediaAsset("verified-image", products[0]!.id, "image", products[0]!.imageUrl!, true, "verified"),
        mediaAsset("verified-video", products[0]!.id, "video", products[0]!.videoUrl!, true, "verified"),
        mediaAsset("unverified-image", products[1]!.id, "image", products[1]!.imageUrl!, false),
        mediaAsset("unverified-video", products[1]!.id, "video", products[1]!.videoUrl!, false),
        mediaAsset("private-image", products[2]!.id, "image", products[2]!.imageUrl!, true),
        mediaAsset("private-video", products[2]!.id, "video", products[2]!.videoUrl!, true),
        mediaAsset("special-use-image", products[3]!.id, "image", products[3]!.imageUrl!, true),
        mediaAsset("special-use-video", products[3]!.id, "video", products[3]!.videoUrl!, true),
        mediaAsset("pending-identity-image", products[4]!.id, "image", products[4]!.imageUrl!, true, "pending"),
        mediaAsset("rejected-identity-image", products[5]!.id, "image", products[5]!.imageUrl!, true, "rejected")
      ] as never;
    },
    getCurrentProductIdentitySnapshots: async (productIds: string[]) => productIds.map((productId) => {
      const snapshot = identitySnapshotFor(productId);
      return { productId, snapshot, hash: hashProductMediaIdentitySnapshot(snapshot) };
    })
  } as never;

  const app = createApp(services);
  try {
    const response = await app.inject({ method: "GET", url: "/api/v1/public/shop" });
    assert.equal(response.statusCode, 200);
    const items = response.json().data;
    assert.equal(items.length, 6);
    assert.equal(items[0].imageUrl, products[0]!.imageUrl);
    assert.equal(items[0].videoUrl, products[0]!.videoUrl);
    assert.equal(Object.hasOwn(items[1], "imageUrl"), false);
    assert.equal(Object.hasOwn(items[1], "videoUrl"), false);
    assert.equal(Object.hasOwn(items[2], "imageUrl"), false);
    assert.equal(Object.hasOwn(items[2], "videoUrl"), false);
    assert.equal(Object.hasOwn(items[3], "imageUrl"), false);
    assert.equal(Object.hasOwn(items[3], "videoUrl"), false);
    assert.equal(Object.hasOwn(items[4], "imageUrl"), false);
    assert.equal(Object.hasOwn(items[5], "imageUrl"), false);
    assert.equal(mediaLookupCalls, 1);
  } finally {
    await app.close();
  }
});


test("GET /api/v1/public/shop returns a bounded paginated catalog envelope", async () => {
  const app = createApp();
  try {
    const response = await app.inject({ method: "GET", url: "/api/v1/public/shop" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { data: [], hasMore: false, page: 1, pageSize: 24 });
  } finally {
    await app.close();
  }
});

test("GET /api/v1/public/shop rejects pagination values outside supported bounds", async () => {
  const app = createApp();
  try {
    const response = await app.inject({ method: "GET", url: "/api/v1/public/shop?page=0&pageSize=100" });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "VALIDATION_ERROR");

    const deepPage = await app.inject({ method: "GET", url: "/api/v1/public/shop?page=101" });
    assert.equal(deepPage.statusCode, 400);
    assert.equal(deepPage.json().error, "VALIDATION_ERROR");
  } finally {
    await app.close();
  }
});

test("GET /api/v1/public/shop loads media evidence only for the returned page and fails closed", async () => {
  const services = createInMemoryServices();
  const productId = "f13b6b18-2c1a-4f31-8c44-1c1e1a6a9a31";
  let receivedQuery: { query: string; page: number; pageSize: number } | undefined;
  const lookedUpProductIds: string[][] = [];
  services.publicShopCatalog = {
    listPage: async (input) => {
      receivedQuery = input;
      return {
        data: [{
          id: productId,
          referenceNumber: 25,
          name: "Lampu Uji",
          trackingCode: "TRACK25",
          imageUrl: "https://cdn.example.com/lampu.jpg"
        }],
        hasMore: false,
        page: 2,
        pageSize: 24
      };
    }
  };
  services.productMediaAssets = {
    listByProducts: async (productIds: string[]) => {
      lookedUpProductIds.push(productIds);
      return [];
    }
  } as unknown as ProductMediaAssetRepository;

  const app = createApp(services);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/public/shop?query=lampu&page=2&pageSize=24"
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(receivedQuery, { query: "lampu", page: 2, pageSize: 24 });
    assert.deepEqual(lookedUpProductIds, [[productId]]);
    assert.deepEqual(response.json(), {
      data: [{
        id: productId,
        referenceNumber: 25,
        name: "Lampu Uji",
        trackingCode: "TRACK25"
      }],
      hasMore: false,
      page: 2,
      pageSize: 24
    });
  } finally {
    await app.close();
  }
});


test("GET /api/v1/public/shop fails closed when the production SQL catalog is unavailable", async () => {
  const services = createInMemoryServices();
  services.publicShopCatalogFallbackAllowed = false;
  let fullListCalls = 0;
  services.marketplace.listProducts = async () => { fullListCalls += 1; return []; };
  services.marketplace.listAffiliateOffers = async () => { fullListCalls += 1; return []; };
  services.tracking.list = async () => { fullListCalls += 1; return []; };

  const app = createApp(services);
  try {
    const response = await app.inject({ method: "GET", url: "/api/v1/public/shop" });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error, "PUBLIC_SHOP_CATALOG_UNAVAILABLE");
    assert.equal(fullListCalls, 0, "production must never fall back to full-table repository reads");
  } finally {
    await app.close();
  }
});

 
test("TikTok approval confirmation wakes the publication scheduler", async () => {
  const services = createInMemoryServices();
  let triggerCalls = 0;
  const jobId = "00000000-0000-4000-8000-000000000201";
  services.publicationScheduler.trigger = async () => {
    triggerCalls += 1;
    return [];
  };
  services.publicationJobs.confirmWithApproval = async () => ({ id: jobId, status: "pending" }) as never;
  const token = "publication-scheduler-test-token-1234";
  const app = createApp(services, { auth: { enabled: true, token, operatorId: "operator-test", role: "operator" } });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/publication-jobs/${jobId}/confirm`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        privacyLevel: "PUBLIC_TO_EVERYONE",
        disableComment: false,
        disableDuet: false,
        disableStitch: false,
        commercialDisclosureEnabled: true,
        brandOrganicToggle: true,
        brandContentToggle: false,
        musicUsageConfirmed: true,
        previewConfirmed: true
      }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, "pending");
    assert.equal(triggerCalls, 1);
  } finally {
    await app.close();
  }
});


test("POST /api/v1/products/:productId/media-upload stores product media with unverified rights", async () => {
  const services = createInMemoryServices();
  const productId = "f13b6b18-2c1a-4f31-8c44-1c1e1a6a9a31";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvWQAAAAASUVORK5CYII=",
    "base64"
  );
  const saved: Array<Record<string, unknown>> = [];
  services.productMediaUpload = new (await import("../../src/domain/product-media-upload-service.js")).ProductMediaUploadService(
    { async findById(id: string) { return id === productId ? { id } : undefined; } },
    {
      async findByProductAndHash() { return undefined; },
      async listByProduct() { return []; },
      async save(asset) { saved.push(asset as unknown as Record<string, unknown>); return asset; }
    },
    { async upload(input) { return { bucket: "affiliate-media", key: input.key }; }, async remove() {} },
    { maxImageBytes: 1024 * 1024, maxVideoBytes: 45 * 1024 * 1024 }
  );
  const token = "product-media-upload-test-token-1234";
  const app = createApp(services, { auth: { enabled: true, token, operatorId: "operator-test", role: "operator" } });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/media-upload?kind=image`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-media-mime-type": "image/png",
        "x-media-source-publisher": "Pemilik media yang menyatakan izin",
        "content-length": String(png.byteLength)
      },
      payload: png
    });
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(response.json().productId, productId);
    assert.equal(response.json().sourceProvider, "user_upload");
    assert.equal(response.json().rightsStatus, "unverified");
    assert.equal(response.json().rightsEvidenceUrl, null);
    assert.equal(saved.length, 1);
  } finally {
    await app.close();
  }
});

test("POST /api/v1/products/:productId/media-upload requires operator authorization", async () => {
  const app = createApp(undefined, {
    auth: { enabled: true, token: "product-media-upload-auth-token-1234", operatorId: "operator-test", role: "operator" }
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/products/f13b6b18-2c1a-4f31-8c44-1c1e1a6a9a31/media-upload?kind=image",
      headers: { "content-type": "application/octet-stream", "x-media-mime-type": "image/png", "content-length": "8" },
      payload: Buffer.from("12345678")
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().error, "UNAUTHORIZED");
  } finally {
    await app.close();
  }
});


test("new Shopee media candidate imports trigger one autonomous cycle but re-imports do not", async () => {
  const { createInMemoryServices } = await import("../../src/domain/container.js");
  const services = createInMemoryServices();
  let triggerCalls = 0;
  let alreadyImported = false;
  services.autonomousScheduler.trigger = async () => {
    triggerCalls += 1;
    return undefined;
  };
  services.productMediaCandidateImport = {
    async importApprovedCandidate() {
      return {
        alreadyImported,
        asset: {
          id: "44444444-4444-4444-8444-444444444444",
          productId: "33333333-3333-4333-8333-333333333333",
          rightsStatus: "unverified",
          identityStatus: "verified"
        }
      };
    }
  } as never;
  const productId = "33333333-3333-4333-8333-333333333333";
  const candidateId = "55555555-5555-4555-8555-555555555555";
  const token = "shopee-media-import-trigger-token-1234";
  const app = createApp(services, {
    auth: { enabled: true, token, operatorId: "admin-import-test", role: "admin" }
  });

  try {
    const firstImport = await app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/media-candidates/${candidateId}/import`,
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(firstImport.statusCode, 201, firstImport.body);
    assert.equal(triggerCalls, 1);

    alreadyImported = true;
    const repeatedImport = await app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/media-candidates/${candidateId}/import`,
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(repeatedImport.statusCode, 200, repeatedImport.body);
    assert.equal(triggerCalls, 1);
  } finally {
    await app.close();
  }
});

test("Shopee external media candidate intake is visible in the admin pending review queue", async () => {
  const { createInMemoryServices } = await import("../../src/domain/container.js");
  const { ExternalProductMediaCandidateService } = await import("../../src/domain/external-product-media-candidate.js");
  const services = createInMemoryServices();
  const productId = "33333333-3333-4333-8333-333333333333";
  const product = {
    id: productId,
    status: "active",
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
    category: "Kitchen",
    productUrl: "https://shopee.co.id/product/1087682735/23059146337",
    discoverySignals: { productIdentity: { brand: "GSM" } }
  };
  const persisted = new Map<string, any>();
  const candidateRepository = {
    async saveMany(records: any[]) {
      for (const record of records) {
        const key = [record.productId, record.provider, record.candidateHash].join(":");
        const existing = persisted.get(key);
        persisted.set(key, existing ? { ...existing, ...record, id: existing.id } : record);
      }
      return records.map((record) => persisted.get([record.productId, record.provider, record.candidateHash].join(":")));
    },
    async listPendingByProduct(id: string) {
      return [...persisted.values()].filter((candidate) => candidate.productId === id && candidate.reviewStatus === "pending");
    }
  };
  services.externalProductMediaCandidateIntake = new ExternalProductMediaCandidateService(
    { async findById(id: string) { return id === productId ? product as never : undefined; } },
    candidateRepository as never
  );
  services.productMediaCandidates = candidateRepository as never;
  const token = "shopee-media-review-admin-token-1234";
  const app = createApp(services, {
    auth: { enabled: true, token, operatorId: "admin-review-test", role: "admin" }
  });

  try {
    const registration = await app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/media-candidates/external`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mediaKind: "image",
        mediaUrl: "https://down-id.img.susercontent.com/file/public-image",
        landingPageUrl: "https://shopee.co.id/GSM-Crisper-Tray-i.1087682735.29266113579",
        title: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
        sourcePublisher: "Shopee",
        galleryIndex: 0
      }
    });
    assert.equal(registration.statusCode, 201, registration.body);
    const registered = registration.json();
    assert.equal(registered.reviewStatus, "pending");
    assert.equal(registered.identityStatus, "review_required");
    assert.equal(registered.rightsStatus, "unverified");

    const response = await app.inject({
      method: "GET",
      url: `/api/v1/products/${productId}/media-candidates?status=pending`,
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(response.statusCode, 200, response.body);
    const queue = response.json().data;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].provider, "external_public_listing");
    assert.equal(queue[0].landingPageUrl, "https://shopee.co.id/GSM-Crisper-Tray-i.1087682735.29266113579");
    assert.equal(queue[0].imageUrl, "https://down-id.img.susercontent.com/file/public-image");
    assert.equal(queue[0].sourceMetadata.galleryIndex, 0);
    assert.equal(queue[0].rightsStatus, "unverified");
    assert.equal(queue[0].reviewStatus, "pending");
  } finally {
    await app.close();
  }
});
