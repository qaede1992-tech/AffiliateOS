import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;
const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function expectBlockedUntilCommit(
  pool: Pool,
  deletionClient: PoolClient,
  referenceClient: PoolClient,
  operation: () => Promise<unknown>,
  expectedError: RegExp
): Promise<void> {
  const pidResult = await referenceClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const referencePid = pidResult.rows[0]?.pid;
  assert.ok(referencePid, "reference connection must expose its PostgreSQL backend PID");
  const pending = operation().then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error: error as Error })
  );

  const deadline = Date.now() + 5_000;
  let isWaitingForLock = false;
  while (Date.now() < deadline) {
    const activity = await pool.query<{ wait_event_type: string | null }>(
      "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1 AND state = 'active'",
      [referencePid]
    );
    if (activity.rows[0]?.wait_event_type === "Lock") {
      isWaitingForLock = true;
      break;
    }
    await delay(20);
  }
  assert.equal(isWaitingForLock, true, "reference query must be observed waiting on the deletion transaction's row lock");
  await deletionClient.query("COMMIT");
  const result = await pending;
  assert.equal(result.ok, false, "reference operation must be rejected after tombstone commits");
  if (!result.ok) assert.match(result.error.message, expectedError);
}

test("PostgreSQL reference triggers serialize concurrent media attachment and reservation activation with deletion", {
  skip: !databaseUrl,
  timeout: 30_000
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const marketplaceId = randomUUID();
  const productId = randomUUID();
  const assetId = randomUUID();
  const contentId = randomUUID();
  const jobId = randomUUID();
  const reservationId = randomUUID();
  const timestamp = new Date().toISOString();
  const bucket = "affiliate-media";
  const objectKey = `integration-tests/${assetId}.jpg`;
  const deletionClient = await pool.connect();
  const referenceClient = await pool.connect();

  try {
    await pool.query(
      `INSERT INTO public.marketplaces
        (id, name, slug, provider_slug, connection_mode, status, configuration, created_at, updated_at)
       VALUES ($1, 'Deletion concurrency integration test', $2, 'test-provider', 'affiliate_feed', 'active', '{}'::jsonb, $3, $3)`,
      [marketplaceId, `deletion-race-${marketplaceId}`, timestamp]
    );
    await pool.query(
      `INSERT INTO public.products
        (id, marketplace_id, external_product_id, name, price_cents, currency, product_url, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'Deletion race fixture', 1000, 'IDR', 'https://example.test/product', 'active', $4, $4)`,
      [productId, marketplaceId, `external-${productId}`, timestamp]
    );
    await pool.query(
      `INSERT INTO public.product_media_assets
        (id, product_id, kind, bucket, object_key, mime_type, byte_size, sha256, source_url)
       VALUES ($1, $2, 'image', $3, $4, 'image/jpeg', 128, $5, 'https://example.test/media.jpg')`,
      [assetId, productId, bucket, objectKey, "c".repeat(64)]
    );
    await pool.query(
      `INSERT INTO public.content (id, product_id, platform, content_type, status, created_at, updated_at)
       VALUES ($1, $2, 'instagram', 'image', 'draft', $3, $3)`,
      [contentId, productId, timestamp]
    );
    await pool.query(
      `INSERT INTO public.publication_jobs
        (id, content_id, idempotency_key, status, attempt_count, scheduled_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'processing', 1, $4, $4, $4)`,
      [jobId, contentId, `deletion-race:${jobId}`, timestamp]
    );
    await pool.query(
      `INSERT INTO public.publication_dispatch_reservations
        (id, job_id, content_id, provider, state, idempotency_key, snapshot, snapshot_hash, created_at, updated_at)
       VALUES ($1, $2, $3, 'instagram-graph', 'safe_to_retry', $4, $5::jsonb, $6, $7, $7)`,
      [
        reservationId, jobId, contentId, `deletion-race:${reservationId}`,
        JSON.stringify({ mediaIntegrity: { productMediaAssets: [] } }), "d".repeat(64), timestamp
      ]
    );

    await deletionClient.query("BEGIN");
    await deletionClient.query(
      `UPDATE public.product_media_assets
       SET deletion_status = 'pending_cleanup', deleted_at = now(),
           deleted_by = 'integration-test-admin', deletion_reason = 'concurrency test'
       WHERE id = $1`,
      [assetId]
    );
    await expectBlockedUntilCommit(
      pool,
      deletionClient,
      referenceClient,
      () => referenceClient.query(
        `/* deletion-race-media-attachment */
         INSERT INTO public.media_assets (id, content_id, kind, source, reference, created_at, updated_at)
         VALUES ($1, $2, 'image', 'object-storage', $3, $4, $4)`,
        [randomUUID(), contentId, `${bucket}/${objectKey}`, timestamp]
      ),
      /not active and cannot be attached/
    );

    await deletionClient.query("BEGIN");
    await deletionClient.query(
      `UPDATE public.product_media_assets
       SET deletion_status = 'cleanup_failed', deleted_at = now(),
           deleted_by = 'integration-test-admin', deletion_reason = 'concurrency test retry'
       WHERE id = $1`,
      [assetId]
    );
    await expectBlockedUntilCommit(
      pool,
      deletionClient,
      referenceClient,
      () => referenceClient.query(
        `/* deletion-race-reservation-activation */
         UPDATE public.publication_dispatch_reservations
         SET state = 'reserved',
             snapshot = $2::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [
          reservationId,
          JSON.stringify({ mediaIntegrity: { productMediaAssets: [{ id: assetId }] } })
        ]
      ),
      /missing or deleted product media asset/
    );
  } finally {
    await deletionClient.query("ROLLBACK").catch(() => undefined);
    await referenceClient.query("ROLLBACK").catch(() => undefined);
    referenceClient.release();
    deletionClient.release();
    await pool.query("DELETE FROM public.publication_dispatch_reservations WHERE id = $1", [reservationId]);
    await pool.query("DELETE FROM public.publication_jobs WHERE id = $1", [jobId]);
    await pool.query("DELETE FROM public.media_assets WHERE content_id = $1", [contentId]);
    await pool.query("DELETE FROM public.content WHERE id = $1", [contentId]);
    await pool.query("DELETE FROM public.product_media_deletion_audits WHERE asset_id = $1", [assetId]);
    await pool.query("DELETE FROM public.product_media_assets WHERE id = $1", [assetId]);
    await pool.query("DELETE FROM public.products WHERE id = $1", [productId]);
    await pool.query("DELETE FROM public.marketplaces WHERE id = $1", [marketplaceId]);
    await pool.end();
  }
});
