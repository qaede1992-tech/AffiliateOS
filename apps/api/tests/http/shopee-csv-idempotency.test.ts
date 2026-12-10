import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/app.js";
import { buildProductMediaSearchQuery } from "../../src/domain/product-media-catalog-search.js";
import { buildWikimediaCommonsQueries } from "../../src/domain/product-media-wikimedia-search.js";
import { ProductMediaDiscoveryRunner } from "../../src/domain/product-media-discovery-runner.js";

test("Shopee CSV import is idempotent when the same export is submitted twice", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Idempotent CSV Partner", email: "idempotent-csv@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();

    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
      '51510405637,"Keranjang Laundry","Rp13.000","718","U-Living","6,5%","Rp779","https://shopee.co.id/product/1431148808/51510405637","https://s.shopee.co.id/1BNAo1lYo8"',
      '43551822948,"Mini Powerbank","Rp109.000","10RB+","Gojodoq","8,5%","Rp8.720","https://shopee.co.id/product/1412347694/43551822948","https://s.shopee.co.id/113kbimC97"',
    ].join("\n");

    const importCsv = () => app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv, sourceReference: "repeat-export.csv" },
    });

    const first = await importCsv();
    assert.equal(first.statusCode, 201);
    const firstResult = first.json();
    assert.equal(firstResult.importedProducts, 2);
    assert.equal(firstResult.importedOffers, 2);

    const second = await importCsv();
    assert.equal(second.statusCode, 201);
    const secondResult = second.json();
    assert.equal(secondResult.importedProducts, 2);
    assert.equal(secondResult.importedOffers, 2);
    assert.deepEqual(secondResult.affiliateOfferIds, firstResult.affiliateOfferIds);

    const products = await app.inject({ method: "GET", url: "/api/v1/products" });
    const offers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
    assert.equal(products.statusCode, 200);
    assert.equal(offers.statusCode, 200);
    assert.equal(products.json().data.length, 2);
    assert.equal(offers.json().data.length, 2);
  } finally {
    await app.close();
  }
});


test("Shopee CSV reimport without an image column preserves previously imported product media", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Media Preservation Partner", email: "media-preservation@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();

    const productUrl = "https://shopee.co.id/product/123/456";
    const affiliateUrl = "https://s.shopee.co.id/abc";
    const imageUrl = "https://cf.shopee.co.id/file/product-image.jpg";
    const csvWithImage = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra,Link Gambar",
      `456,"Produk Media","Rp55.000","100","Toko Media","8,5%","Rp4.675","${productUrl}","${affiliateUrl}","${imageUrl}"`,
    ].join("\n");
    const csvWithoutImage = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
      `456,"Produk Media","Rp55.000","100","Toko Media","8,5%","Rp4.675","${productUrl}","${affiliateUrl}"`,
    ].join("\n");

    const importCsv = (csv: string) => app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv },
    });
    const first = await importCsv(csvWithImage);
    assert.equal(first.statusCode, 201);
    const afterFirst = await app.inject({ method: "GET", url: "/api/v1/products" });
    assert.equal(afterFirst.json().data[0].imageUrl, imageUrl);
    const productId = afterFirst.json().data[0].id;
    const videoUrl = "https://cf.shopee.co.id/file/product-video.mp4";
    const addVideo = await app.inject({
      method: "PATCH",
      url: `/api/v1/products/${productId}/media`,
      payload: { videoUrl },
    });
    assert.equal(addVideo.statusCode, 200);

    const second = await importCsv(csvWithoutImage);
    assert.equal(second.statusCode, 201);
    const afterSecond = await app.inject({ method: "GET", url: "/api/v1/products" });
    assert.equal(afterSecond.json().data.length, 1);
    assert.equal(afterSecond.json().data[0].imageUrl, imageUrl);
    assert.equal(afterSecond.json().data[0].videoUrl, videoUrl);
  } finally {
    await app.close();
  }
});

test("Shopee CSV import keeps affiliate accounts separate for the same marketplace feed", async () => {
  const app = createApp();
  try {
    const createAffiliate = async (name: string, email: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/affiliates",
        payload: { name, email },
      });
      assert.equal(response.statusCode, 201);
      return response.json();
    };
    const oldAffiliate = await createAffiliate("Legacy Partner", "legacy-partner@example.com");
    const newAffiliate = await createAffiliate("New Fashion IDN", "newfashion-test@example.com");
    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra",
      '"51510405637","Keranjang Laundry","Rp13.000","718","U-Living","6,5%","Rp779","https://shopee.co.id/product/1431148808/51510405637","https://s.shopee.co.id/1BNAo1lYo8"',
    ].join("\n");

    const importFor = (affiliateId: string) => app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId, csv, sourceReference: "multi-affiliate-export.csv" },
    });

    const first = await importFor(oldAffiliate.id);
    assert.equal(first.statusCode, 201);
    const firstOfferId = first.json().affiliateOfferIds[0];

    const second = await importFor(newAffiliate.id);
    assert.equal(second.statusCode, 201);
    const secondOfferId = second.json().affiliateOfferIds[0];
    assert.notEqual(secondOfferId, firstOfferId);

    const verification = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers/verification" });
    assert.equal(verification.statusCode, 200);
    const oldOffer = verification.json().data.find((offer: { id: string }) => offer.id === firstOfferId);
    const newOffer = verification.json().data.find((offer: { id: string }) => offer.id === secondOfferId);
    assert.equal(oldOffer.affiliateId, oldAffiliate.id);
    assert.equal(newOffer.affiliateId, newAffiliate.id);

    const products = await app.inject({ method: "GET", url: "/api/v1/products" });
    const offers = await app.inject({ method: "GET", url: "/api/v1/affiliate-offers" });
    assert.equal(products.json().data.length, 1);
    assert.equal(offers.json().data.length, 2);
  } finally {
    await app.close();
  }
});


test("Shopee CSV import persists available rating and review evidence with source quality", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Product Evidence Partner", email: "product-evidence@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();
    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra,Rating Produk,Jumlah Ulasan",
      '789,Produk Dengan Bukti,Rp55.000,8.500,Toko Bukti,8%,Rp4.400,https://shopee.co.id/product/1/789,https://s.shopee.co.id/evidence,4.9,1.2RB+',
    ].join("\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv, sourceReference: "verified-product-evidence.csv" },
    });
    assert.equal(imported.statusCode, 201);
    const productsResponse = await app.inject({ method: "GET", url: "/api/v1/products" });
    assert.equal(productsResponse.statusCode, 200);
    const product = productsResponse.json().data[0];
    assert.equal(product.ratingMilli, 4900);
    assert.equal(product.reviewCount, 1200);
    assert.equal(product.soldCount, 8500);
    assert.deepEqual(product.discoverySignals.dataQuality, {
      soldCount: "exact",
      reviewCount: "lower_bound",
      ratingMilli: "exact",
      source: "shopee-affiliate-csv",
    });
  } finally {
    await app.close();
  }
});


test("Shopee CSV import carries brand, model, SKU, and variant into product discovery identity metadata", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Identity Metadata Partner", email: "identity-metadata@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();

    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra,Merek,Model,SKU,Varian,Kategori",
      '987654321,"Botol Minum Stainless 1L","Rp89.000","250","Toko Identitas","8%","Rp7.120","https://shopee.co.id/product/1/987654321","https://s.shopee.co.id/identity","AquaPro","AP-1000","SKU-AP-1000-BLK","Hitam 1 Liter","Peralatan Dapur"',
    ].join("\n");

    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv, sourceReference: "identity-metadata.csv" },
    });
    assert.equal(imported.statusCode, 201);

    const productsResponse = await app.inject({ method: "GET", url: "/api/v1/products" });
    assert.equal(productsResponse.statusCode, 200);
    const product = productsResponse.json().data.find((item: { externalProductId?: string }) => item.externalProductId === "987654321")
      ?? productsResponse.json().data[0];
    assert.ok(product);
    assert.equal(product.category, "Peralatan Dapur");
    assert.deepEqual(product.discoverySignals.productIdentity, {
      brand: "AquaPro",
      model: "AP-1000",
      sku: "SKU-AP-1000-BLK",
      variant: "Hitam 1 Liter",
    });
    const persistedIdentity = {
      name: product.name,
      category: product.category,
      ...product.discoverySignals.productIdentity,
    };
    const openverseQuery = buildProductMediaSearchQuery(persistedIdentity);
    const wikimediaQueries = buildWikimediaCommonsQueries(persistedIdentity);
    assert.match(openverseQuery, /AquaPro.*AP-1000.*SKU-AP-1000-BLK.*Hitam 1 Liter/);
    assert.deepEqual(wikimediaQueries, [
      "AP-1000 SKU-AP-1000-BLK",
      "AquaPro AP-1000 SKU-AP-1000-BLK",
      "AquaPro AP-1000 SKU-AP-1000-BLK Hitam 1 Liter water bottle"
    ]);

    const outboundRequests: URL[] = [];
    const savedCandidates: unknown[] = [];
    const providerFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      outboundRequests.push(url);
      const body = url.hostname === "commons.wikimedia.org"
        ? { query: { pages: [] } }
        : { results: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      {
        async listByProduct() { return []; },
        async findByProductAndHash() { return undefined; },
        async save(asset: never) { return asset; }
      },
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      undefined,
      {
        async hasPendingByProductAndQuery() { return false; },
        async listPendingByProduct() { return []; },
        async saveMany(candidates: unknown[]) { savedCandidates.push(...candidates); return candidates; }
      } as never,
      { fetchImpl: providerFetch },
      undefined,
      providerFetch
    );
    await runner.discover(product, true);
    const openverseRequest = outboundRequests.find((url) => url.hostname === "api.openverse.org");
    const wikimediaRequest = outboundRequests.find((url) => url.hostname === "commons.wikimedia.org");
    assert.ok(openverseRequest, "the persisted CSV product must reach Openverse");
    assert.match(openverseRequest.searchParams.get("q") ?? "", /AquaPro.*AP-1000.*SKU-AP-1000-BLK.*Hitam 1 Liter/);
    assert.ok(wikimediaRequest, "empty Openverse results must reach the bounded Wikimedia fallback");
    assert.equal(wikimediaRequest.searchParams.get("gsrsearch"), wikimediaQueries[0]);
    const providerSearchRequests = outboundRequests.filter((url) => url.hostname === "api.openverse.org" || url.hostname === "commons.wikimedia.org");
    assert.equal(providerSearchRequests.filter((url) => url.hostname === "api.openverse.org").length, 1, "one Openverse request is allowed per discovery cycle");
    assert.equal(providerSearchRequests.filter((url) => url.hostname === "commons.wikimedia.org").length, 3, "structured identity fallback is bounded to three Wikimedia queries");
    assert.equal(savedCandidates.length, 0, "empty provider responses must not create unreviewable media candidates");
  } finally {
    await app.close();
  }
});


test("Shopee CSV media import records per-asset provenance without asserting usage rights", async () => {
  const app = createApp();
  try {
    const affiliateResponse = await app.inject({
      method: "POST",
      url: "/api/v1/affiliates",
      payload: { name: "Media Provenance Partner", email: "media-provenance@example.com" },
    });
    assert.equal(affiliateResponse.statusCode, 201);
    const affiliate = affiliateResponse.json();
    const imageUrl = "https://cf.shopee.co.id/file/provenance-image.jpg";
    const videoUrl = "https://cf.shopee.co.id/file/provenance-video.mp4";
    const csv = [
      "ID Produk,Nama Produk,Harga,Penjualan,Nama Toko,Komisi hingga,Komisi,Link Produk,Link Komisi Ekstra,Link Gambar,Link Video",
      "123456,\"Produk Provenance\",\"Rp55.000\",\"100\",\"Toko Provenance\",\"8%\",\"Rp4.400\",\"https://shopee.co.id/product/1/123456\",\"https://s.shopee.co.id/provenance\",\"" + imageUrl + "\",\"" + videoUrl + "\"",
    ].join("\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/marketplaces/shopee-affiliate-feed/import-csv",
      payload: { affiliateId: affiliate.id, csv, sourceReference: "media-provenance-export.csv" },
    });
    assert.equal(imported.statusCode, 201);
    const products = await app.inject({ method: "GET", url: "/api/v1/products" });
    assert.equal(products.statusCode, 200);
    const product = products.json().data[0];
    assert.equal(product.imageUrl, imageUrl);
    assert.equal(product.videoUrl, videoUrl);
    assert.equal(product.discoverySignals.mediaImport.image.source, "shopee-affiliate-csv");
    assert.equal(product.discoverySignals.mediaImport.image.sourceReference, "media-provenance-export.csv");
    assert.ok(Number.isFinite(Date.parse(product.discoverySignals.mediaImport.image.importedAt)));
    assert.equal(product.discoverySignals.mediaImport.video.source, "shopee-affiliate-csv");
    assert.equal(product.discoverySignals.mediaImport.video.sourceReference, "media-provenance-export.csv");
    assert.ok(Number.isFinite(Date.parse(product.discoverySignals.mediaImport.video.importedAt)));
    assert.equal(product.discoverySignals.mediaImport.rightsStatus, undefined);
  } finally {
    await app.close();
  }
});
