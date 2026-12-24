import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptedFileSocialCredentialStore } from "../src/domain/encrypted-file-social-credentials.js";

const secret = "test-social-credential-store-key-32-chars";
const credential = {
  accessToken: "provider-access-token-do-not-leak",
  refreshToken: "provider-refresh-token-do-not-leak",
  expiresAt: "2030-01-01T00:00:00.000Z"
};

async function withStore(run: (store: EncryptedFileSocialCredentialStore, path: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "affiliateos-social-credentials-"));
  const path = join(directory, "social-credentials.enc");
  try {
    await run(EncryptedFileSocialCredentialStore.fromSecret(path, secret), path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("encrypted social credential store persists credentials without plaintext and survives reconstruction", async () => {
  await withStore(async (store, path) => {
    await store.store("vault://social/instagram/account-1", credential);

    const raw = await readFile(path, "utf8");
    assert.doesNotMatch(raw, /provider-access-token-do-not-leak/);
    assert.doesNotMatch(raw, /provider-refresh-token-do-not-leak/);

    const reconstructed = EncryptedFileSocialCredentialStore.fromSecret(path, secret);
    assert.deepEqual(
      await reconstructed.resolve("vault://social/instagram/account-1"),
      credential
    );
  });
});

test("encrypted social credential store serializes concurrent writes without losing entries", async () => {
  await withStore(async (store) => {
    await Promise.all([
      store.store("vault://social/instagram/account-1", { accessToken: "instagram-token" }),
      store.store("vault://social/tiktok/account-2", { accessToken: "tiktok-token" }),
      store.store("vault://social/x/account-3", { accessToken: "x-token" })
    ]);

    assert.deepEqual(await store.resolve("vault://social/instagram/account-1"), { accessToken: "instagram-token" });
    assert.deepEqual(await store.resolve("vault://social/tiktok/account-2"), { accessToken: "tiktok-token" });
    assert.deepEqual(await store.resolve("vault://social/x/account-3"), { accessToken: "x-token" });
  });
});

test("encrypted social credential store rejects a wrong encryption key", async () => {
  await withStore(async (store, path) => {
    await store.store("vault://social/instagram/account-1", credential);
    const wrongKeyStore = EncryptedFileSocialCredentialStore.fromSecret(
      path,
      "different-social-credential-store-key-32"
    );

    await assert.rejects(
      () => wrongKeyStore.resolve("vault://social/instagram/account-1"),
      /Unable to read social credential store/
    );
  });
});

test("encrypted social credential store deletes credentials and rejects missing references", async () => {
  await withStore(async (store) => {
    const reference = "vault://social/instagram/account-1";
    await store.store(reference, credential);
    await store.delete(reference);

    await assert.rejects(
      () => store.resolve(reference),
      /Social credential was not found/
    );
  });
});

test("encrypted social credential store rejects short secrets and malformed envelopes", async () => {
  await withStore(async (_store, path) => {
    assert.throws(
      () => EncryptedFileSocialCredentialStore.fromSecret(path, "too-short"),
      /at least 32 characters/
    );

    const malformed = EncryptedFileSocialCredentialStore.fromSecret(path, secret);
    await (await import("node:fs/promises")).writeFile(path, JSON.stringify({ version: 99 }));
    await assert.rejects(
      () => malformed.resolve("vault://social/instagram/account-1"),
      /Unable to read social credential store/
    );
  });
});
