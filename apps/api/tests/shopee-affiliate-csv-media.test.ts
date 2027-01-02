import assert from "node:assert/strict";
import test from "node:test";
import { parseShopeeAffiliateCsv } from "../src/domain/shopee-affiliate-csv.js";

const baseHeaders = [
  "ID Produk",
  "Nama Produk",
  "Harga",
  "Penjualan",
  "Nama Toko",
  "Komisi hingga",
  "Komisi",
  "Link Produk",
  "Link Komisi Ekstra"
];
const baseRow = [
  "123",
  "Produk Contoh",
  "100000",
  "1.000",
  "Toko Contoh",
  "5%",
  "5000",
  "https://shopee.co.id/product/1",
  "https://shope.ee/abc"
];

test("Shopee CSV preserves Indonesian Link Gambar and Link Video columns", () => {
  const imageUrl = "https://cdn.example.test/media/product-image.jpg";
  const videoUrl = "https://cdn.example.test/media/product-video.mp4";
  const csv = [
    [...baseHeaders, "Link Gambar", "Link Video"].join(","),
    [...baseRow, imageUrl, videoUrl].join(",")
  ].join("\n");

  const result = parseShopeeAffiliateCsv(csv);

  assert.deepEqual(result.errors, []);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.imageUrl, imageUrl);
  assert.equal(result.rows[0]?.videoUrl, videoUrl);
});

test("Shopee CSV preserves snake-case image_url and video_url aliases", () => {
  const imageUrl = "https://cdn.example.test/media/product-image.jpg";
  const videoUrl = "https://cdn.example.test/media/product-video.mp4";
  const csv = [
    [...baseHeaders, "image_url", "video_url"].join(","),
    [...baseRow, imageUrl, videoUrl].join(",")
  ].join("\n");

  const result = parseShopeeAffiliateCsv(csv);

  assert.deepEqual(result.errors, []);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.imageUrl, imageUrl);
  assert.equal(result.rows[0]?.videoUrl, videoUrl);
});
