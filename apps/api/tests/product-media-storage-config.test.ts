import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

const apiRoot = resolve(import.meta.dirname, "..");
const configPath = resolve(apiRoot, "src/config.ts");

function loadConfig(overrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: "postgresql://affiliateos:secret@localhost:5432/affiliateos"
  };
  delete env.PRODUCT_MEDIA_STORAGE_PATH;
  delete env.PRODUCT_MEDIA_DELIVERY_SIGNING_KEY;
  delete env.PRODUCT_MEDIA_PUBLIC_BASE_URL;
  Object.assign(env, overrides);
  return spawnSync(process.execPath, ["--import", "tsx/esm", "-e", `import(${JSON.stringify(configPath)})`], {
    cwd: apiRoot,
    env,
    encoding: "utf8"
  });
}

test("API config accepts disabled local product media storage", () => {
  const result = loadConfig();
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("API config accepts complete persistent local product media storage settings", () => {
  const result = loadConfig({
    PRODUCT_MEDIA_STORAGE_PATH: "/var/lib/affiliateos/product-media",
    PRODUCT_MEDIA_DELIVERY_SIGNING_KEY: "local-media-signing-key-1234567890",
    PRODUCT_MEDIA_PUBLIC_BASE_URL: "https://api.example.com"
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("API config rejects each incomplete local product media storage combination", () => {
  const partialConfigurations = [
    { PRODUCT_MEDIA_STORAGE_PATH: "/var/lib/affiliateos/product-media" },
    { PRODUCT_MEDIA_DELIVERY_SIGNING_KEY: "local-media-signing-key-1234567890" },
    { PRODUCT_MEDIA_PUBLIC_BASE_URL: "https://api.example.com" },
    {
      PRODUCT_MEDIA_STORAGE_PATH: "/var/lib/affiliateos/product-media",
      PRODUCT_MEDIA_DELIVERY_SIGNING_KEY: "local-media-signing-key-1234567890"
    },
    {
      PRODUCT_MEDIA_STORAGE_PATH: "/var/lib/affiliateos/product-media",
      PRODUCT_MEDIA_PUBLIC_BASE_URL: "https://api.example.com"
    },
    {
      PRODUCT_MEDIA_DELIVERY_SIGNING_KEY: "local-media-signing-key-1234567890",
      PRODUCT_MEDIA_PUBLIC_BASE_URL: "https://api.example.com"
    }
  ];

  for (const configuration of partialConfigurations) {
    const result = loadConfig(configuration);
    assert.notEqual(result.status, 0, JSON.stringify(configuration));
    assert.match(
      result.stderr,
      /must be configured together/i,
      JSON.stringify(configuration)
    );
    assert.doesNotMatch(result.stderr, /local-media-signing-key/);
  }
});
