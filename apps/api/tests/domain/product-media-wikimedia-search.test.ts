import assert from "node:assert/strict";
import test from "node:test";
import { buildWikimediaCommonsQueries, resetWikimediaProviderCircuitForTests, searchWikimediaCommonsProductMedia } from "../../src/domain/product-media-wikimedia-search.js";

const identity = { name: "Sony WH-1000XM5 Wireless Headphones" };

test("searches Wikimedia Commons and preserves attribution and license evidence", async () => {
  let requestedUrl = "";
  let userAgent = "";
  const fetchImpl: typeof fetch = async (input, init) => {
    requestedUrl = String(input);
    userAgent = new Headers(init?.headers).get("user-agent") ?? "";
    return new Response(JSON.stringify({
      query: {
        pages: [{
          title: "File:Sony WH-1000XM5 Wireless Headphones.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb.jpg",
            url: "https://upload.wikimedia.org/original.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC BY 4.0" },
              LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
              Artist: { value: "<a href=\"//commons.wikimedia.org/wiki/User:Example\">Example Photographer</a>" }
            }
          }]
        }]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const results = await searchWikimediaCommonsProductMedia(identity, { fetchImpl, timeoutMs: 1000 });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.provider, "wikimedia_commons");
  assert.equal(results[0]?.license, "by");
  assert.equal(results[0]?.licenseVersion, "4.0");
  assert.equal(results[0]?.creator, "Example Photographer");
  assert.equal(results[0]?.creatorUrl, "https://commons.wikimedia.org/wiki/User:Example");
  assert.equal(results[0]?.rightsStatus, "unverified");
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.match(requestedUrl, /^https:\/\/commons\.wikimedia\.org\/w\/api\.php/);
  assert.match(requestedUrl, /gsrnamespace=6/);
  assert.ok(userAgent.startsWith("AffiliateOS/"));
});

test("rejects files without an explicitly supported reuse license", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Sony WH-1000XM5 Wireless Headphones.jpg",
        imageinfo: [{
          thumburl: "https://upload.wikimedia.org/thumb.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC BY-NC 4.0" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by-nc/4.0/" }
          }
        }]
      }]
    }
  }), { status: 200 });
  assert.deepEqual(await searchWikimediaCommonsProductMedia(identity, { fetchImpl }), []);
});

test("rejects mismatched model identifiers and non-HTTPS media URLs", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Sony WH-1000XM4 Wireless Headphones.jpg",
        imageinfo: [{
          thumburl: "http://upload.wikimedia.org/thumb.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM4.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC0" },
            LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
          }
        }]
      }]
    }
  }), { status: 200 });
  assert.deepEqual(await searchWikimediaCommonsProductMedia({
    name: "Sony Wireless Headphones",
    model: "WH-1000XM5"
  }, { fetchImpl }), []);
});

test("rejects invalid result limits and reports upstream HTTP failures", async () => {
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { maxResults: 21 }),
    /between 1 and 20/
  );
  const fetchImpl: typeof fetch = async () => new Response("blocked", { status: 503 });
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl }),
    /HTTP 503/
  );
});


test("discovers Commons WebM videos using the original media URL, not its poster thumbnail", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Sony WH-1000XM5 Wireless Headphones demonstration.webm",
        imageinfo: [{
          url: "https://upload.wikimedia.org/wikipedia/commons/demo.webm",
          thumburl: "https://thumb.wikimedia.org/video-poster.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5_demonstration.webm",
          mime: "video/webm",
          extmetadata: {
            LicenseShortName: { value: "CC BY 4.0" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0" }
          }
        }]
      }]
    }
  }), { status: 200 });
  const results = await searchWikimediaCommonsProductMedia(identity, { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.mediaKind, "video");
  assert.equal(results[0]?.imageUrl, null);
  assert.equal(results[0]?.videoUrl, "https://upload.wikimedia.org/wikipedia/commons/demo.webm");
  assert.equal(results[0]?.rightsStatus, "unverified");
});

test("rejects unsupported Commons video MIME types", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Sony WH-1000XM5 demonstration.mp4",
        imageinfo: [{
          url: "https://upload.wikimedia.org/wikipedia/commons/demo.mp4",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5_demonstration.mp4",
          mime: "video/mp4",
          extmetadata: {
            LicenseShortName: { value: "CC BY 4.0" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0" }
          }
        }]
      }]
    }
  }), { status: 200 });
  assert.deepEqual(await searchWikimediaCommonsProductMedia(identity, { fetchImpl }), []);
});


test("puts product-specific Wikimedia queries before category fallbacks", () => {
  const backpack = buildWikimediaCommonsQueries({
    name: "CELAH LANGIT GUMMY BACKPACK | Tas Ransel Lucu Wanita Tas Sekolah Tas Kuliah"
  });
  assert.ok(backpack[0]?.includes("celah langit gummy backpack"));
  assert.ok(backpack.includes("backpack"));

  const tumbler = buildWikimediaCommonsQueries({
    name: "MODOFO Tumbler Stainless 710ml Botol Minum Anak Perempuan"
  });
  assert.ok(tumbler[0]?.includes("modofo tumbler stainless"));
  assert.ok(tumbler.includes("water bottle"));

  const sugar = buildWikimediaCommonsQueries({
    name: "Aromanis Brown Sugar 1kg - Gula merah tebu molasses"
  });
  assert.ok(sugar[0]?.includes("aromanis brown sugar"));
  assert.ok(sugar.includes("brown sugar"));

  const honey = buildWikimediaCommonsQueries({
    name: "MADU PUTIH MENTAH PREMIUM"
  });
  assert.ok(honey[0]?.includes("madu putih mentah"));
  assert.ok(honey.includes("honey"));
});

test("maps lipstick holder marketplace titles to a precise organizer query", () => {
  assert.deepEqual(buildWikimediaCommonsQueries({
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006"
  }), ["rak lipstick tempat meja slot top006", "lipstick holder rack", "lipstick storage organizer"]);
});

test("maps Indonesian four-wheel storage racks to bounded English Commons queries", () => {
  assert.deepEqual(buildWikimediaCommonsQueries({
    name: "Square rak susun serbaguna rak dapur portable rak troli plastik organizer sayur dengan 4 roda"
  }), [
    "storage rack",
    "rolling cart",
    "plastic storage trolley"
  ]);
});

test("accepts a licensed storage-trolley lead for human review while keeping rights unverified", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{
      title: "File:Plastic Storage Trolley with Four Shelves.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-storage-trolley.jpg",
        url: "https://upload.wikimedia.org/storage-trolley.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Plastic_Storage_Trolley_with_Four_Shelves.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC BY 4.0" },
          LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
          Artist: { value: "Example creator" }
        }
      }]
    }] }
  }), { status: 200, headers: { "content-type": "application/json" } });
  const results = await searchWikimediaCommonsProductMedia({
    name: "Square rak susun serbaguna rak dapur portable rak troli plastik organizer sayur dengan 4 roda"
  }, { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.equal(results[0]?.identityScore, 55);
  assert.equal(results[0]?.rightsStatus, "unverified");
  assert.equal(results[0]?.license, "by");
});

test("keeps first meaningful product tokens and drops trailing listing codes", () => {
  assert.deepEqual(buildWikimediaCommonsQueries({
    name: "Asthin Force 12 Suplemen Antioksidan Healthy Skin isi 2 Strip"
  }), ["asthin force suplemen"]);
});

test("accepts a product-specific, properly licensed lipstick organizer as review-required", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{
      title: "File:Rak Lipstick Tempat Meja Organizer Tray.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-lipstick-organizer.jpg",
        url: "https://upload.wikimedia.org/lipstick-organizer.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Rak_Lipstick_Tempat_Meja_Organizer_Tray.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC0" },
          LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
        }
      }]
    }] }
  }), { status: 200, headers: { "content-type": "application/json" } });
  const results = await searchWikimediaCommonsProductMedia({
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006"
  }, { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.equal(results[0]?.rightsStatus, "unverified");
  assert.equal(results[0]?.license, "cc0");
});

test("rejects category-relevant results that do not establish product identity", async () => {
  let requestedUrl = "";
  const fetchImpl: typeof fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      query: {
        pages: [{
          title: "File:Military backpack 01.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/backpack.jpg",
            url: "https://upload.wikimedia.org/wikipedia/commons/backpack.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Military_backpack_01.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "http://creativecommons.org/publicdomain/zero/1.0/deed.en" }
            }
          }]
        }]
      }
    }), { status: 200 });
  };

  const results = await searchWikimediaCommonsProductMedia({
    name: "Tas Ransel Lucu Wanita Tas Sekolah Tas Kuliah"
  }, { fetchImpl });
  assert.equal(new URL(requestedUrl).searchParams.get("gsrsearch"), "tas ransel lucu sekolah kuliah");
  assert.equal(results.length, 0);
});

test("hard-rejects category candidates when an explicit model or SKU does not match", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{
      title: "File:Military backpack 01.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-backpack.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Military_backpack_01.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC0" },
          LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
        }
      }]
    }] }
  }), { status: 200 });
  const productName = "Tas Ransel Lucu Wanita Tas Sekolah Tas Kuliah";
  for (const identity of [
    { name: productName, model: "RB-900" },
    { name: productName, sku: "RB-900" }
  ]) {
    const results = await searchWikimediaCommonsProductMedia(identity, { fetchImpl });
    assert.deepEqual(results, []);
  }
});


test("filters category search noise using file titles and descriptions", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [
        {
          title: "File:Baby Smurf eating ice cream.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-icecream.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Baby_Smurf_eating_ice_cream.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
              Description: { value: "A fictional baby eating a dessert." }
            }
          }]
        },
        {
          title: "File:Jabiru feeding its babies.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-birds.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Jabiru_feeding_its_babies.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
              Description: { value: "A bird feeding chicks in a nest." }
            }
          }]
        },
        {
          title: "File:GENTLY Baby Calming Baby Cream 50 g product.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-cream.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Barrier_cream_product.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
              Description: { value: "GENTLY Baby Calming Baby Cream 50 g product." }
            }
          }]
        }
      ]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "GENTLY Baby Calming Baby Cream 50 g | Perlengkapan Bayi"
  }, { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "GENTLY Baby Calming Baby Cream 50 g product.jpg");
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.equal(results[0]?.rightsStatus, "unverified");
});


test("rejects contextual Wikimedia results that mention a category but do not depict the product", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [
        {
          title: "File:Crispy golden potato wedges on a baking tray ready for serving at home.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-potatoes.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Potato_wedges.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC BY 4.0" },
              LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" }
            }
          }]
        },
        {
          title: "File:GSM Crisper Tray Cooper Carbon Steel Ceramic product.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-crisper.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Crisper_tray.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
            }
          }]
        }
      ]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic"
  }, { fetchImpl });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "GSM Crisper Tray Cooper Carbon Steel Ceramic product.jpg");
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.equal(results[0]?.rightsStatus, "unverified");
});

test("rejects cat-food donation and wet-food context from dry cat-food product searches", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [
        {
          title: "File:Cat food donation box in Sainsbury's.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-donation.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Cat_food_donation_box.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
            }
          }]
        },
        {
          title: "File:Cat eating wet cat food.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-wet-food.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Cat_eating_wet_cat_food.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
            }
          }]
        },
        {
          title: "File:MR.VET Makanan kucing kering 1kg Dry cat food kibble.jpg",
          imageinfo: [{
            thumburl: "https://upload.wikimedia.org/thumb-kibble.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Dry_cat_food_kibble.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
            }
          }]
        }
      ]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "MR.VET Makanan kucing kering 1kg"
  }, { fetchImpl });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "MR.VET Makanan kucing kering 1kg Dry cat food kibble.jpg");
});

test("rejects a honey-category wildlife image that does not identify the honey product", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{
      title: "File:Oriental honey buzzard Mudumalai Mar21 DSC01405.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-honey-buzzard.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Oriental_honey_buzzard.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC0" },
          LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
        }
      }]
    }] }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "MADU PUTIH MENTAH PREMIUM 1kg Raw White Honey"
  }, { fetchImpl });

  assert.deepEqual(results, []);
});


test("ignores invalid numeric HTML entities in external attribution metadata", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Sony WH-1000XM5 Wireless Headphones.jpg",
        imageinfo: [{
          thumburl: "https://upload.wikimedia.org/thumb.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC BY 4.0" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
            Artist: { value: "Example Photographer &#128512; &#0; &#55296; &#65535; &#99999999;" }
          }
        }]
      }]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia(identity, { fetchImpl, timeoutMs: 1000 });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.creator, "Example Photographer 😀");
});


test("broadens structured brand/model identity across bounded Wikimedia queries", () => {
  const queries = buildWikimediaCommonsQueries({
    name: "Tumbler stainless steel 1 liter",
    brand: "ExampleBrand",
    model: "TB-100",
    category: "Water Bottle"
  });
  assert.deepEqual(queries, ["TB-100", "ExampleBrand TB-100", "ExampleBrand TB-100 water bottle"]);
});


test("preserves short brand words and alphanumeric model identifiers from marketplace titles", () => {
  assert.deepEqual(buildWikimediaCommonsQueries({ name: "Hot Wheels Nissan Skyline BNR34" }), ["hot wheels nissan skyline bnr34"]);
  assert.deepEqual(buildWikimediaCommonsQueries({ name: "Nutrimax Vitamin D3" }), ["nutrimax vitamin d3 dietary supplement product"]);
  assert.deepEqual(buildWikimediaCommonsQueries({ name: "Huawei MatePad 11 inch" }), ["huawei matepad"]);
  assert.deepEqual(buildWikimediaCommonsQueries({ name: "Greenfields Fresh Milk Triplepack Promo" }), ["greenfields fresh milk"]);
});

test("maps additional Indonesian marketplace categories to focused Wikimedia queries", () => {
  const cases: Array<[string, string]> = [
    ["Unisex Premium Sweater Half Zipper Fleece", "clothing and fashion accessories"],
    ["Aksesoris Mobil Jaring Taruh Hp Rapi Dan Kuat", "automotive accessories"],
    ["Lepet Filter Gantung Aquascape XP06 Free Batu", "aquarium equipment"],
    ["Ternak Syams Goata Base Susu Kambing Etawa Bubuk", "milk powder"],
    ["GOODBABY Keranjang Tirisan Multifungsi 6 In1 Baskom Saringan Sayuran", "colander"],
    ["U-Living Keranjang Laundry Dengan Roda dan Gagang Keranjang Pakaian Kotor Laundry Basket Kapasitas Besar", "laundry basket"],
    ["Tifale Food Kontainer Kotak Penyimpanan Makanan", "food container"],
    ["Omron Wrist Blood Pressure Monitor HEM 6161", "blood pressure monitor"],
    ["NIIMBOT B1 Printer Label Bluetooth", "label printer"],
    ["Sepatu Sneakers Fashion", "sneakers"],
    ["Flimeal Meal Replacement Coklat Susu", "dietary supplement product"],
    ["Teh Tjap Solo Jumbo Teh Tubruk", "tea and coffee"],
    ["GOGOMART Sikat Sepatu Multifungsi", "shoe cleaning brush"],
    ["Masker Duckbill Isi 50pcs Facemask", "protective face mask"],
    ["Tisu Wajah 3 Ply", "facial tissue"],
    ["JOODUTP Filter Kran Air Kain", "water faucet filter"],
    ["Kahf Antiperspirant Deodorant Roll On", "deodorant"],
    ["RINSO Cair Anti Noda", "household cleaning products"],
    ["Scarlite Perfume Unisex", "perfume bottle"],
    ["Hanasui Mattedorable Lipstick", "cosmetics and skincare"],
    ["INVEN Bulu Mata Tanpa Lem", "false eyelashes"],
    ["Rak Penyimpanan Serbaguna Plastik", "plastic storage trolley"],
    ["Keset Lantai Motif Karakter", "floor mat"],
    ["MamyPoko Pants Diaper", "baby diaper"],
    ["Joyko Permanent Marker Dual Tip", "permanent marker pen"],
    ["Shampo Makarizo Sachet", "shampoo bottle"],
    ["HAN RIVER Kipas Angin 3in1", "electric fan"],
    ["Dapurmanja Panci Masak Stainless Steel", "cookware"],
    ["GOODBABY Sarung Tangan Plastik Sekali Pakai", "disposable gloves"]
  ];
  for (const [name, expected] of cases) {
    const queries = buildWikimediaCommonsQueries({ name });
    assert.ok(queries.some((query) => query.includes(expected)), name);
    assert.ok(queries.length <= 3, name);
  }
});

test("uses the imported CSV category when the listing title is generic", () => {
  assert.deepEqual(buildWikimediaCommonsQueries({
    name: "Item 3pcs Premium",
    category: "Fashion > Bags > Backpack"
  }), ["backpack"]);
});

test("does not return category-only Commons results as product media candidates", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{
      title: "File:Oven Tray.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-oven-tray.jpg",
        url: "https://upload.wikimedia.org/oven-tray.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Oven_Tray.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC0" },
          LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
        }
      }]
    }] }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic"
  }, { fetchImpl });

  assert.equal(results.length, 0);
});

test("accepts canonical HTTP Creative Commons license metadata and normalizes it to HTTPS", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [{ title: "File:Zeelandia Vanilla Milk Powder.jpg", imageinfo: [{
      thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/milk-powder.jpg",
      descriptionurl: "https://commons.wikimedia.org/wiki/File:Milk_powder.jpg",
      mime: "image/jpeg",
      extmetadata: {
        LicenseShortName: { value: "CC BY-SA 3.0" },
        LicenseUrl: { value: "http://creativecommons.org/licenses/by-sa/3.0/" },
        Artist: { value: "Example Photographer" }
      }
    }]}]}
  }), { status: 200, headers: { "content-type": "application/json" } });
  const results = await searchWikimediaCommonsProductMedia({ name: "Zeelandia Vanilla Milk Powder" }, { fetchImpl, timeoutMs: 1000 });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.license, "by-sa");
  assert.equal(results[0]?.licenseVersion, "3.0");
  assert.equal(results[0]?.licenseUrl, "https://creativecommons.org/licenses/by-sa/3.0/");
  assert.equal(results[0]?.rightsStatus, "unverified");
});

test("rejects license URLs outside the canonical Creative Commons host", async () => {
  const invalidLicenseUrls = [
    "http://creativecommons.org.evil.example/licenses/by/4.0/",
    "https://evil.example/creativecommons.org/licenses/by/4.0/",
    "https://user:password@creativecommons.org/licenses/by/4.0/",
    "ftp://creativecommons.org/licenses/by/4.0/"
  ];
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: invalidLicenseUrls.map((licenseUrl, index) => ({
      title: "File:Sony WH-1000XM5 Wireless Headphones " + index + ".jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb-" + index + ".jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5_" + index + ".jpg",
        mime: "image/jpeg",
        extmetadata: { LicenseShortName: { value: "CC BY 4.0" }, LicenseUrl: { value: licenseUrl } }
      }]
    }))}
  }), { status: 200, headers: { "content-type": "application/json" } });
  assert.deepEqual(await searchWikimediaCommonsProductMedia(identity, { fetchImpl }), []);
});


test("pauses all Wikimedia searches after a provider-wide HTTP 429", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response("rate limited", { status: 429 });
  };

  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl }),
    /HTTP 429/
  );
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia({ name: "Another product" }, { fetchImpl }),
    /temporarily paused after HTTP 429/
  );
  assert.equal(calls, 1, "provider cooldown must prevent another outbound request");
  resetWikimediaProviderCircuitForTests(fetchImpl);
});

test("pauses all Wikimedia searches after a provider-wide HTTP 403", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response("forbidden", { status: 403 });
  };

  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl }),
    /HTTP 403/
  );
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia({ name: "Another product" }, { fetchImpl }),
    /temporarily paused after HTTP 403/
  );
  assert.equal(calls, 1);
  resetWikimediaProviderCircuitForTests(fetchImpl);
});

test("pauses all Wikimedia searches briefly after a provider-wide HTTP 5xx", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response("provider error", { status: 503 });
  };

  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl }),
    /HTTP 503/
  );
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia({ name: "Another product" }, { fetchImpl }),
    /temporarily paused after HTTP 503/
  );
  assert.equal(calls, 1);
  resetWikimediaProviderCircuitForTests(fetchImpl);
});


test("rejects animal and pest imagery returned by generic food-container searches", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    query: { pages: [
      {
        title: "File:Brown Rat with food container.jpg",
        imageinfo: [{
          thumburl: "https://upload.wikimedia.org/thumb-rat.jpg",
          url: "https://upload.wikimedia.org/rat.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Brown_Rat_with_food_container.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC0" },
            LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
          }
        }]
      },
      {
        title: "File:Hongzhuo Food Container.jpg",
        imageinfo: [{
          thumburl: "https://upload.wikimedia.org/thumb-container.jpg",
          url: "https://upload.wikimedia.org/container.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Hongzhuo_Food_Container.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC0" },
            LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" }
          }
        }]
      }
    ] }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const results = await searchWikimediaCommonsProductMedia({
    name: "Hongzhuo Food Container"
  }, { fetchImpl });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "Hongzhuo Food Container.jpg");
  assert.equal(results[0]?.identityStatus, "review_required");
  assert.equal(results[0]?.rightsStatus, "unverified");
});

test("caps actual Wikimedia HTTP requests after a successful response even when category search has fallbacks", async () => {
  let calls = 0;
  let requestedQuery = "";
  const fetchImpl: typeof fetch = async (input) => {
    calls += 1;
    requestedQuery = new URL(String(input)).searchParams.get("gsrsearch") ?? "";
    return new Response(JSON.stringify({ query: { pages: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const identity = { name: "GSM Crisper Tray Cooper Carbon Steel Ceramic" };
  assert.ok(buildWikimediaCommonsQueries(identity).length > 1);
  await searchWikimediaCommonsProductMedia(identity, { fetchImpl, maxRequests: 1 });
  assert.equal(calls, 1, "successful low-result searches must still respect the outbound request cap");
  assert.equal(requestedQuery, buildWikimediaCommonsQueries(identity)[0]);
});

test("uses distinct bounded Wikimedia queries for structured identifiers and category context", () => {
  const queries = buildWikimediaCommonsQueries({
    name: "Organizer",
    brand: "ExampleBrand",
    model: "Top006",
    sku: "SKU-42",
    category: "Rak Lipstick"
  });
  assert.deepEqual(queries, ["Top006 SKU-42", "ExampleBrand Top006 SKU-42", "ExampleBrand Top006 SKU-42 lipstick holder rack"]);
});


test("runs a video-constrained Commons query and prioritizes a matching video over image results", async () => {
  const requestedUrls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const requestedUrl = String(input);
    requestedUrls.push(requestedUrl);
    const isVideoQuery = new URL(requestedUrl).searchParams.get("gsrsearch")?.includes("filetype:video") ?? false;
    const page = isVideoQuery ? {
      title: "File:Sony WH-1000XM5 Wireless Headphones demonstration.webm",
      imageinfo: [{
        url: "https://upload.wikimedia.org/wikipedia/commons/demo.webm",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5_demonstration.webm",
        mime: "video/webm",
        extmetadata: {
          LicenseShortName: { value: "CC BY 4.0" },
          LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" }
        }
      }]
    } : {
      title: "File:Sony WH-1000XM5 Wireless Headphones.jpg",
      imageinfo: [{
        thumburl: "https://upload.wikimedia.org/thumb.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Sony_WH-1000XM5.jpg",
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: "CC BY 4.0" },
          LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" }
        }
      }]
    };
    return new Response(JSON.stringify({ query: { pages: [page] } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const results = await searchWikimediaCommonsProductMedia(identity, { fetchImpl, maxResults: 1, maxRequests: 2 });
  assert.equal(requestedUrls.length, 2);
  assert.equal(new URL(requestedUrls[1] ?? "").searchParams.get("gsrsearch"), "sony wh wireless headphones 1000xm5 filetype:video");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.mediaKind, "video");
  assert.equal(results[0]?.videoUrl, "https://upload.wikimedia.org/wikipedia/commons/demo.webm");
});
test("persists Wikimedia provider cooldown across independent search instances", async () => {
  let stored: { providerKey: string; pausedUntil: string; reason: string } | undefined;
  const repository = {
    async findActive(providerKey: string, now: string) {
      return stored?.providerKey === providerKey && Date.parse(stored.pausedUntil) > Date.parse(now) ? stored : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string; now: string }) {
      stored = { providerKey: input.providerKey, pausedUntil: input.pausedUntil, reason: input.reason };
    }
  };
  let firstCalls = 0;
  const firstFetch: typeof fetch = async () => {
    firstCalls += 1;
    return new Response("rate limited", { status: 429 });
  };
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl: firstFetch, providerCooldowns: repository }),
    /HTTP 429/
  );
  assert.equal(firstCalls, 1);
  assert.equal(stored?.providerKey, "wikimedia_commons");
  assert.equal(stored?.reason, "http_429");
  assert.ok(Date.parse(stored!.pausedUntil) - Date.now() > 14 * 60_000);

  let secondCalls = 0;
  const secondFetch: typeof fetch = async () => {
    secondCalls += 1;
    return new Response(JSON.stringify({ query: { pages: [] } }), { status: 200 });
  };
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia({ name: "Another product" }, { fetchImpl: secondFetch, providerCooldowns: repository }),
    /temporarily paused after HTTP 429/
  );
  assert.equal(secondCalls, 0, "a second runner must observe the persisted provider cooldown before making a request");
});

test("fails closed when persistent Wikimedia cooldown state cannot be read", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ query: { pages: [] } }), { status: 200 });
  };
  const repository = {
    async findActive() { throw new Error("database unavailable"); },
    async pause() { throw new Error("database unavailable"); }
  };
  await assert.rejects(
    () => searchWikimediaCommonsProductMedia(identity, { fetchImpl, providerCooldowns: repository }),
    /cooldown state is unavailable/
  );
  assert.equal(calls, 0, "provider traffic must stop when persistent cooldown state cannot be checked");
});
