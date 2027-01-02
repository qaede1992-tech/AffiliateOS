import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMigrationLedger,
  findCompensatedHistoricalMigrationGaps,
  getPendingMigrationSchemaExemptions
} from "../scripts/migration-ledger-preflight.mjs";

const migrations = [
  { tag: "0001_initial", when: 100 },
  { tag: "0002_existing", when: 200 },
  { tag: "0003_new", when: 300 },
  { tag: "0004_newer", when: 400 }
];

test("preflight accepts only a contiguous suffix of newer pending migrations", () => {
  const result = classifyMigrationLedger({
    trackedMigrations: migrations,
    appliedTimestamps: new Set([100, 200])
  });

  assert.deepEqual(result.pendingMigrations.map((item) => item.tag), ["0003_new", "0004_newer"]);
  assert.deepEqual(result.historicalMissingMigrations, []);
  assert.equal(result.latestAppliedTimestamp, 200);
  assert.equal(result.latestAppliedIndex, 1);
});

test("preflight classifies a missing migration before the latest applied timestamp as historical drift", () => {
  const result = classifyMigrationLedger({
    trackedMigrations: migrations,
    appliedTimestamps: new Set([100, 300, 400])
  });

  assert.deepEqual(result.pendingMigrations, []);
  assert.deepEqual(result.historicalMissingMigrations.map((item) => item.tag), ["0002_existing"]);
});

test("preflight separates historical drift from a newer pending suffix", () => {
  const result = classifyMigrationLedger({
    trackedMigrations: migrations,
    appliedTimestamps: new Set([100, 300])
  });

  assert.deepEqual(result.pendingMigrations.map((item) => item.tag), ["0004_newer"]);
  assert.deepEqual(result.historicalMissingMigrations.map((item) => item.tag), ["0002_existing"]);
});

test("preflight uses journal order when migration timestamps are non-monotonic", () => {
  const nonMonotonicMigrations = [
    { tag: "0001_applied", when: 100 },
    { tag: "0002_historical_gap", when: 500 },
    { tag: "0003_applied_after_gap", when: 200 },
    { tag: "0004_pending", when: 600 }
  ];

  const result = classifyMigrationLedger({
    trackedMigrations: nonMonotonicMigrations,
    appliedTimestamps: new Set([100, 200])
  });

  assert.deepEqual(result.pendingMigrations.map((item) => item.tag), ["0004_pending"]);
  assert.deepEqual(result.historicalMissingMigrations.map((item) => item.tag), ["0002_historical_gap"]);
  assert.equal(result.latestAppliedTimestamp, 200);
  assert.equal(result.latestAppliedIndex, 2);
});

test("preflight rejects ledger timestamps absent from the checked-out journal", () => {
  assert.throws(
    () => classifyMigrationLedger({ trackedMigrations: migrations, appliedTimestamps: new Set([100, 999]) }),
    /absent from the checked-out journal/
  );
});

test("preflight refuses an empty ledger instead of treating the whole journal as pending", () => {
  assert.throws(
    () => classifyMigrationLedger({ trackedMigrations: migrations, appliedTimestamps: new Set() }),
    /ledger is empty/
  );
});

test("legacy 0056/0057 gaps are compensated only as an exact pair with 0059 recorded", () => {
  const legacy = [
    "0056_tiktok_publication_approval_and_media_duration",
    "0057_content_products_multi_product_story"
  ];
  assert.deepEqual(
    [...findCompensatedHistoricalMigrationGaps({
      missingMigrations: legacy,
      appliedTimestamps: new Set([590]),
      compensationTimestamp: 590,
      forwardRepairTimestamp: 690
    })].sort(),
    [...legacy].sort()
  );
  assert.equal(findCompensatedHistoricalMigrationGaps({
    missingMigrations: legacy,
    appliedTimestamps: new Set(),
    compensationTimestamp: 590,
    forwardRepairTimestamp: 690
  }).size, 0);
  assert.equal(findCompensatedHistoricalMigrationGaps({
    missingMigrations: [legacy[0]],
    appliedTimestamps: new Set([590]),
    compensationTimestamp: 590,
    forwardRepairTimestamp: 690
  }).size, 0);
});

test("the 0067 historical gap is compensated only when 0069 is recorded", () => {
  const gap = "0067_reconcile_drifted_tiktok_and_content_products";
  assert.equal(findCompensatedHistoricalMigrationGaps({
    missingMigrations: [gap],
    appliedTimestamps: new Set([690]),
    compensationTimestamp: 590,
    forwardRepairTimestamp: 690
  }).has(gap), true);
  assert.equal(findCompensatedHistoricalMigrationGaps({
    missingMigrations: [gap],
    appliedTimestamps: new Set(),
    compensationTimestamp: 590,
    forwardRepairTimestamp: 690
  }).size, 0);
});


test("pending provider-event migrations exempt only their exact retry and lease schema objects", () => {
  const lease = getPendingMigrationSchemaExemptions(new Set(["0024_provider_event_processing_lease"]));
  assert.deepEqual([...lease.tables], []);
  assert.deepEqual([...lease.columns], ["provider_events.processing_started_at"]);
  assert.deepEqual([...lease.indexes], ["provider_events_processing_idx"]);

  const retry = getPendingMigrationSchemaExemptions(new Set(["0054_provider_event_retry_backoff"]));
  assert.deepEqual([...retry.tables], []);
  assert.deepEqual([...retry.columns].sort(), ["provider_events.next_attempt_at", "provider_events.retry_count"]);
  assert.deepEqual([...retry.indexes], ["provider_events_retry_idx"]);

  assert.equal(retry.columns.has("provider_events.processing_started_at"), false);
  assert.equal(lease.columns.has("provider_events.retry_count"), false);
  assert.equal(lease.indexes.has("provider_events_retry_idx"), false);
});

test("pending schema exemptions are limited to objects created by the exact pending migration", () => {
  const known = getPendingMigrationSchemaExemptions(new Set(["0060_test_data_retention_markers"]));
  assert.deepEqual([...known.tables], []);
  assert.deepEqual([...known.columns].sort(), ["autonomous_runs.is_test", "campaigns.is_test"]);
  assert.deepEqual([...known.indexes].sort(), ["autonomous_runs_test_created_idx", "campaigns_test_created_idx"]);

  const unknown = getPendingMigrationSchemaExemptions(new Set(["0088_unreviewed_schema_change"]));
  assert.equal(unknown.tables.size, 0);
  assert.equal(unknown.columns.size, 0);
  assert.equal(unknown.indexes.size, 0);

  const verificationIndex = getPendingMigrationSchemaExemptions(
    new Set(["0088_affiliate_offers_verification_cursor_index"])
  );
  assert.equal(verificationIndex.tables.size, 0);
  assert.equal(verificationIndex.columns.size, 0);
  assert.deepEqual([...verificationIndex.indexes], ["affiliate_offers_verification_cursor_idx"]);
});

test("pending Shopee media migrations exempt only their exact new tables, columns, and indexes", () => {
  const pending = getPendingMigrationSchemaExemptions(new Set(["0076_product_media_candidates", "0078_product_media_candidate_review_audit", "0084_product_media_identity_review", "0087_product_media_discovery_cooldown", "0091_product_media_video_candidates", "0094_product_media_deletion_lifecycle", "0095_product_media_deletion_reference_guards", "0096_product_media_identity_snapshot", "0097_product_media_candidate_source_metadata", "0098_product_media_provider_cooldowns"]));
  assert.deepEqual([...pending.tables].sort(), ["product_media_candidate_review_audits", "product_media_candidates", "product_media_deletion_audits", "product_media_discovery_attempts", "product_media_identity_audits", "product_media_provider_cooldowns"]);
  assert.equal(pending.columns.has("product_media_candidates.id"), true);
  assert.equal(pending.columns.has("product_media_candidate_review_audits.previous_status"), true);
  assert.equal(pending.columns.has("product_media_identity_audits.previous_identity_status"), true);
  assert.equal(pending.columns.has("product_media_discovery_attempts.next_retry_at"), true);
  assert.equal(pending.columns.has("product_media_deletion_audits.storage_backend"), true);
  assert.equal(pending.columns.has("product_media_provider_cooldowns.provider_key"), true);
  assert.equal(pending.columns.has("product_media_candidates.video_url"), true);
  assert.equal(pending.columns.has("product_media_candidates.source_metadata"), true);
  assert.equal(pending.columns.has("product_media_assets.product_identity_snapshot_hash"), true);
  assert.equal(pending.indexes.has("product_media_candidates_product_kind_review_idx"), true);
  assert.equal(pending.indexes.has("product_media_candidates_product_provider_hash_unique"), true);
  assert.equal(pending.indexes.has("media_assets_reference_source_idx"), true);
  assert.equal(pending.indexes.has("publication_dispatch_reservations_media_assets_gin_idx"), true);
  assert.equal(pending.indexes.has("product_media_provider_cooldowns_paused_until_idx"), true);
  const unrelated = getPendingMigrationSchemaExemptions(new Set(["0097_product_media_candidate_source_metadata"]));
  assert.deepEqual([...unrelated.tables], []);
  assert.deepEqual([...unrelated.columns], ["product_media_candidates.source_metadata"]);
  assert.deepEqual([...unrelated.indexes], []);
});


test("pending Story migrations exempt only their own table and RLS objects", () => {
  const tablePending = getPendingMigrationSchemaExemptions(
    new Set(["0100_instagram_story_manual_confirmations"])
  );
  assert.deepEqual([...tablePending.tables], ["story_publication_confirmations"]);
  assert.deepEqual([...tablePending.rlsTables], []);
  assert.deepEqual([...tablePending.columns], []);
  assert.deepEqual([...tablePending.indexes], []);

  const rlsPending = getPendingMigrationSchemaExemptions(
    new Set(["0101_story_publication_confirmations_runtime_rls"])
  );
  assert.deepEqual([...rlsPending.tables], []);
  assert.deepEqual([...rlsPending.rlsTables], ["story_publication_confirmations"]);
  assert.deepEqual([...rlsPending.columns], []);
  assert.deepEqual([...rlsPending.indexes], []);

  const bothPending = getPendingMigrationSchemaExemptions(new Set([
    "0100_instagram_story_manual_confirmations",
    "0101_story_publication_confirmations_runtime_rls"
  ]));
  assert.deepEqual([...bothPending.tables], ["story_publication_confirmations"]);
  assert.deepEqual([...bothPending.rlsTables], ["story_publication_confirmations"]);

  const unrelated = getPendingMigrationSchemaExemptions(
    new Set(["0102_public_shop_published_content_index"])
  );
  assert.deepEqual([...unrelated.tables], []);
  assert.deepEqual([...unrelated.rlsTables], []);
});
