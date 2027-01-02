import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { findDuplicateSupabaseMigrationNames } from "./supabase-migration-ledger-audit.mjs";
import { classifyMigrationLedger, getPendingMigrationSchemaExemptions } from "./migration-ledger-preflight.mjs";

// Match drizzle.config.ts so schema/ledger verification targets the migration connection when configured.
const connectionString = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("MIGRATION_DATABASE_URL or DATABASE_URL is required. Copy .env.example to .env and start PostgreSQL first.");
}

const journal = JSON.parse(await readFile(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"));
const trackedMigrations = journal.entries;
if (!Array.isArray(trackedMigrations) || trackedMigrations.length === 0) {
  throw new Error("Drizzle migration journal has no tracked migrations.");
}

const errors = [];
const allowPendingSuffix = process.argv.includes("--allow-pending-suffix");
let pendingSuffixTags = [];
const pendingMigrationTags = allowPendingSuffix
  ? new Set((process.env.MIGRATION_PREFLIGHT_PENDING_TAGS ?? "").split(",").map((tag) => tag.trim()).filter(Boolean))
  : new Set();
const {
  tables: pendingSchemaTables,
  rlsTables: pendingRlsTables,
  columns: pendingSchemaColumns,
  indexes: pendingSchemaIndexes
} = getPendingMigrationSchemaExemptions(pendingMigrationTags);
const migrationByTimestamp = new Map();
const trackedMigrationHashes = new Map();

function findCompensatedMigrationGaps({
  missingMigrations,
  compensationTimestamp,
  appliedTimestamps,
  schemaObjectsPresent,
  forwardRepairTimestamp
}) {
  const legacyGapTags = [
    "0056_tiktok_publication_approval_and_media_duration",
    "0057_content_products_multi_product_story"
  ];
  const forwardRepairGapTag = "0067_reconcile_drifted_tiktok_and_content_products";
  const compensatedTags = new Set();
  const missing = new Set(missingMigrations);
  const hasLegacyPair = legacyGapTags.every((tag) => missing.has(tag));
  const onlyApprovedGaps = missingMigrations.every((tag) =>
    legacyGapTags.includes(tag) || tag === forwardRepairGapTag
  );
  if (!onlyApprovedGaps || !schemaObjectsPresent) return compensatedTags;
  if (
    hasLegacyPair &&
    compensationTimestamp !== null &&
    appliedTimestamps.has(compensationTimestamp)
  ) {
    for (const tag of legacyGapTags) compensatedTags.add(tag);
  }
  if (
    missing.has(forwardRepairGapTag) &&
    forwardRepairTimestamp !== null &&
    appliedTimestamps.has(forwardRepairTimestamp)
  ) {
    compensatedTags.add(forwardRepairGapTag);
  }
  return compensatedTags;
}

// Fail closed if the historical-gap exception is accidentally broadened.
const fixtureMissing = [
  "0056_tiktok_publication_approval_and_media_duration",
  "0057_content_products_multi_product_story"
];
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: fixtureMissing,
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: true
}).size, 2);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: fixtureMissing,
  compensationTimestamp: 200,
  appliedTimestamps: new Set(),
  schemaObjectsPresent: true
}).size, 0);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: fixtureMissing,
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: false
}).size, 0);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: ["0001_affiliateos_foundation"],
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: true
}).size, 0);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: ["0056_tiktok_publication_approval_and_media_duration"],
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: true
}).size, 0);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: ["0057_content_products_multi_product_story"],
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: true
}).size, 0);
assert.equal(findCompensatedMigrationGaps({
  missingMigrations: [
    "0056_tiktok_publication_approval_and_media_duration",
    "0057_content_products_multi_product_story",
    "0001_affiliateos_foundation"
  ],
  compensationTimestamp: 200,
  appliedTimestamps: new Set([200]),
  schemaObjectsPresent: true
}).size, 0);

for (const migration of trackedMigrations) {
  const timestamp = Number(migration.when);
  if (!Number.isSafeInteger(timestamp)) {
    errors.push(`Migration ${migration.tag} has an invalid timestamp: ${migration.when}.`);
    continue;
  }
  if (migrationByTimestamp.has(timestamp)) {
    errors.push(`Journal timestamp ${timestamp} is duplicated by ${migrationByTimestamp.get(timestamp).tag} and ${migration.tag}.`);
    continue;
  }

  const migrationPath = new URL(`${migration.tag}.sql`, new URL("../drizzle/", import.meta.url));
  const migrationSql = await readFile(migrationPath);
  const sqlText = migrationSql.toString("utf8");
  // Drizzle hashes the exact file bytes. Production migrations may have been
  // applied from Windows checkouts (CRLF), while CI checks out LF files.
  // Accept only hashes for byte-identical SQL with LF/CRLF line-ending styles.
  const lfSql = sqlText.replace(/\r\n/g, "\n");
  const hashVariants = new Set([
    createHash("sha256").update(migrationSql).digest("hex"),
    createHash("sha256").update(lfSql, "utf8").digest("hex"),
    createHash("sha256").update(lfSql.replace(/\n/g, "\r\n"), "utf8").digest("hex")
  ]);
  migrationByTimestamp.set(timestamp, migration);
  trackedMigrationHashes.set(timestamp, { tag: migration.tag, hashes: hashVariants });
}

const client = new Client({ connectionString });
const expectedTables = [
  "affiliates", "offers", "conversions", "commissions", "marketplaces", "affiliate_accounts",
  "products", "affiliate_offers", "campaigns", "campaign_offers", "tracking_links", "clicks",
  "social_accounts", "content", "oauth_states", "conversion_attributions", "provider_events",
  "publication_jobs", "media_assets", "publication_operations", "content_products", "product_media_assets",
  "product_media_rights_audits", "product_media_candidates", "product_media_candidate_review_audits",
  "product_media_identity_audits", "product_media_deletion_audits",
  "product_media_discovery_attempts", "product_media_provider_cooldowns",
  "story_publication_confirmations"
];
const expectedIndexes = [
  "tracking_links_campaign_idx", "products_marketplace_external_unique", "commissions_conversion_unique",
  "provider_events_account_external_unique", "provider_events_status_received_idx",
  "provider_events_processing_idx", "provider_events_retry_idx",
  "publication_jobs_idempotency_unique", "publication_jobs_due_idx",
  "publication_operations_provider_operation_unique", "media_assets_content_idx",
  "content_products_product_idx", "content_products_offer_idx", "content_products_content_position_idx",
  "campaigns_test_created_idx", "autonomous_runs_test_created_idx",
  "product_media_assets_product_hash_unique", "product_media_assets_bucket_key_unique", "product_media_assets_product_kind_idx",
  "product_media_assets_source_candidate_unique", "product_media_assets_identity_status_idx",
  "product_media_candidates_product_provider_hash_unique", "media_assets_reference_source_idx",
  "publication_dispatch_reservations_media_assets_gin_idx",
  "product_media_assets_rights_status_idx", "product_media_rights_audits_asset_created_idx",
  "product_media_rights_audits_product_created_idx", "product_media_assets_deletion_status_created_idx",
  "product_media_deletion_audits_asset_created_idx", "product_media_assets_cleanup_due_idx",
  "product_media_candidates_product_review_idx", "product_media_candidates_product_kind_review_idx",
  "product_media_candidate_review_audits_candidate_created_idx", "product_media_candidate_review_audits_product_created_idx",
  "product_media_identity_audits_asset_created_idx", "product_media_identity_audits_product_created_idx",
  "product_media_provider_cooldowns_paused_until_idx"
];
const expectedColumns = [
  ["provider_events", "processing_started_at"],
  ["provider_events", "retry_count"],
  ["provider_events", "next_attempt_at"],
  ["publication_jobs", "confirmed_at"],
  ["publication_jobs", "tiktok_approval"],
  ["media_assets", "duration_seconds"],
  ["campaigns", "is_test"],
  ["autonomous_runs", "is_test"],
  ["autonomous_action_outcomes", "recovery_quality_score"],
  ["product_media_assets", "id"],
  ["product_media_assets", "product_id"],
  ["product_media_assets", "kind"],
  ["product_media_assets", "bucket"],
  ["product_media_assets", "object_key"],
  ["product_media_assets", "mime_type"],
  ["product_media_assets", "byte_size"],
  ["product_media_assets", "sha256"],
  ["product_media_assets", "source_url"],
  ["product_media_assets", "created_at"],
  ["product_media_assets", "source_publisher"], ["product_media_assets", "rights_status"],
  ["product_media_assets", "rights_basis"], ["product_media_assets", "rights_evidence_url"],
  ["product_media_assets", "rights_verified_at"], ["product_media_assets", "width_px"],
  ["product_media_assets", "height_px"], ["product_media_assets", "duration_ms"],
  ["product_media_assets", "has_audio"], ["product_media_assets", "source_import_provider"],
  ["product_media_assets", "source_import_reference"], ["product_media_assets", "source_imported_at"],
  ["product_media_assets", "deletion_status"], ["product_media_assets", "deleted_at"],
  ["product_media_assets", "deleted_by"], ["product_media_assets", "deletion_reason"],
  ["product_media_assets", "storage_cleanup_completed_at"], ["product_media_assets", "storage_cleanup_attempts"],
  ["product_media_assets", "storage_cleanup_next_attempt_at"], ["product_media_assets", "storage_cleanup_lease_until"],
  ["product_media_assets", "storage_cleanup_last_error"],
  ["product_media_assets", "source_provider"], ["product_media_assets", "source_candidate_id"],
  ["product_media_assets", "source_landing_page_url"], ["product_media_assets", "source_title"],
  ["product_media_assets", "source_query"], ["product_media_assets", "source_creator"],
  ["product_media_assets", "source_creator_url"], ["product_media_assets", "source_license"],
  ["product_media_assets", "source_license_version"], ["product_media_assets", "source_license_url"],
  ["product_media_assets", "identity_status"], ["product_media_assets", "identity_reviewed_by"],
  ["product_media_assets", "identity_reviewed_at"], ["product_media_assets", "identity_review_reason"],
  ["product_media_assets", "product_identity_snapshot"], ["product_media_assets", "product_identity_snapshot_hash"],
  ["product_media_candidates", "id"], ["product_media_candidates", "product_id"],
  ["product_media_candidates", "provider"], ["product_media_candidates", "candidate_hash"],
  ["product_media_candidates", "query"], ["product_media_candidates", "title"],
  ["product_media_candidates", "image_url"], ["product_media_candidates", "video_url"],
  ["product_media_candidates", "media_kind"], ["product_media_candidates", "landing_page_url"],
  ["product_media_candidates", "creator"], ["product_media_candidates", "creator_url"],
  ["product_media_candidates", "license"], ["product_media_candidates", "license_version"],
  ["product_media_candidates", "license_url"], ["product_media_candidates", "source_publisher"],
  ["product_media_candidates", "identity_score"], ["product_media_candidates", "identity_status"],
  ["product_media_candidates", "identity_reasons"],
  ["product_media_candidates", "review_status"], ["product_media_candidates", "rights_status"],
  ["product_media_candidates", "reviewed_by"], ["product_media_candidates", "reviewed_at"],
  ["product_media_candidates", "review_reason"], ["product_media_candidates", "reviewed_product_identity_snapshot"],
  ["product_media_candidates", "reviewed_product_identity_snapshot_hash"], ["product_media_candidates", "source_metadata"],
  ["product_media_candidates", "created_at"], ["product_media_candidates", "updated_at"],
  ["product_media_candidate_review_audits", "id"], ["product_media_candidate_review_audits", "candidate_id"],
  ["product_media_candidate_review_audits", "product_id"], ["product_media_candidate_review_audits", "actor_id"],
  ["product_media_candidate_review_audits", "actor_role"], ["product_media_candidate_review_audits", "action"],
  ["product_media_candidate_review_audits", "reason"], ["product_media_candidate_review_audits", "previous_status"],
  ["product_media_candidate_review_audits", "new_status"], ["product_media_candidate_review_audits", "created_at"],
  ["product_media_candidate_review_audits", "product_identity_snapshot"],
  ["product_media_candidate_review_audits", "product_identity_snapshot_hash"],
  ["product_media_identity_audits", "id"], ["product_media_identity_audits", "asset_id"],
  ["product_media_identity_audits", "product_id"], ["product_media_identity_audits", "actor_id"],
  ["product_media_identity_audits", "actor_role"], ["product_media_identity_audits", "action"],
  ["product_media_identity_audits", "reason"], ["product_media_identity_audits", "previous_identity_status"],
  ["product_media_identity_audits", "new_identity_status"], ["product_media_identity_audits", "created_at"],
  ["product_media_identity_audits", "product_identity_snapshot"], ["product_media_identity_audits", "product_identity_snapshot_hash"],
  ["product_media_discovery_attempts", "product_id"], ["product_media_discovery_attempts", "fingerprint"],
  ["product_media_discovery_attempts", "status"], ["product_media_discovery_attempts", "next_retry_at"],
  ["product_media_provider_cooldowns", "provider_key"], ["product_media_provider_cooldowns", "paused_until"],
  ["product_media_provider_cooldowns", "reason"], ["product_media_provider_cooldowns", "updated_at"],
  ["product_media_rights_audits", "id"], ["product_media_rights_audits", "asset_id"],
  ["product_media_rights_audits", "product_id"], ["product_media_rights_audits", "actor_id"],
  ["product_media_rights_audits", "actor_role"], ["product_media_rights_audits", "action"],
  ["product_media_rights_audits", "reason"], ["product_media_rights_audits", "previous_rights_status"],
  ["product_media_rights_audits", "new_rights_status"], ["product_media_rights_audits", "rights_basis"],
  ["product_media_rights_audits", "rights_evidence_url"], ["product_media_rights_audits", "source_publisher"],
  ["product_media_rights_audits", "created_at"],
  ["product_media_deletion_audits", "id"], ["product_media_deletion_audits", "asset_id"],
  ["product_media_deletion_audits", "product_id"], ["product_media_deletion_audits", "actor_id"],
  ["product_media_deletion_audits", "actor_role"], ["product_media_deletion_audits", "reason"],
  ["product_media_deletion_audits", "storage_backend"], ["product_media_deletion_audits", "bucket"],
  ["product_media_deletion_audits", "object_key"], ["product_media_deletion_audits", "created_at"]
];

await client.connect();
try {
  // This verifier is also used as the production migration preflight. Keep every
  // catalog/ledger inspection read-only so a failed preflight cannot mutate data.
  await client.query("SET default_transaction_read_only = on");
  const { rows: tableRows } = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])",
    [expectedTables.filter((table) => !pendingSchemaTables.has(table))]
  );
  const actualTables = new Set(tableRows.map((row) => row.table_name));
  const missingTables = expectedTables.filter((table) => !pendingSchemaTables.has(table) && !actualTables.has(table));
  if (missingTables.length > 0) {
    errors.push(`Missing expected tables: ${missingTables.join(", ")}.`);
  }

  // Story confirmations must use the same explicit runtime-role RLS baseline
  // as the rest of the application. During a read-only pre-migration check,
  // only migration 0101 may temporarily exempt this table's RLS contract.
  if (actualTables.has("story_publication_confirmations") &&
      !pendingRlsTables.has("story_publication_confirmations")) {
    const { rows: storySecurityRows } = await client.query(
      `SELECT c.relrowsecurity,
              has_table_privilege('affiliateos_runtime', c.oid, 'SELECT') AS can_select,
              has_table_privilege('affiliateos_runtime', c.oid, 'INSERT') AS can_insert,
              has_table_privilege('affiliateos_runtime', c.oid, 'UPDATE') AS can_update,
              has_table_privilege('affiliateos_runtime', c.oid, 'DELETE') AS can_delete,
              EXISTS (
                SELECT 1 FROM pg_policies p
                 WHERE p.schemaname = 'public'
                   AND p.tablename = c.relname
                   AND p.cmd = 'ALL'
                   AND 'affiliateos_runtime'::name = ANY(p.roles)
                   AND p.qual = 'true'
                   AND p.with_check = 'true'
              ) AS has_runtime_policy
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'story_publication_confirmations'`
    );
    const storySecurity = storySecurityRows[0];
    if (!storySecurity ||
        storySecurity.relrowsecurity !== true ||
        storySecurity.can_select !== true ||
        storySecurity.can_insert !== true ||
        storySecurity.can_update !== true ||
        storySecurity.can_delete !== true ||
        storySecurity.has_runtime_policy !== true) {
      errors.push("Story publication confirmations must have RLS enabled and explicit affiliateos_runtime CRUD policy.");
    }
  }

  const expectedIndexesToCheck = expectedIndexes.filter((index) => !pendingSchemaIndexes.has(index));
  const { rows: indexRows } = await client.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])",
    [expectedIndexesToCheck]
  );
  const actualIndexes = new Set(indexRows.map((row) => row.indexname));
  const missingIndexes = expectedIndexesToCheck.filter((index) => !actualIndexes.has(index));
  if (missingIndexes.length > 0) {
    errors.push(`Missing expected indexes: ${missingIndexes.join(", ")}.`);
  }

  const { rows: columnRows } = await client.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND (table_name, column_name) IN (" + expectedColumns.map(([table, column]) => "('" + table + "', '" + column + "')").join(", ") + ")"
  );
  const actualColumns = new Set(columnRows.map((row) => `${row.table_name}.${row.column_name}`));
  const missingColumns = expectedColumns
    .map(([table, column]) => `${table}.${column}`)
    .filter((column) => !pendingSchemaColumns.has(column) && !actualColumns.has(column));
  if (missingColumns.length > 0) {
    errors.push(`Missing expected columns: ${missingColumns.join(", ")}.`);
  }

  // Verify the reconciled objects' definitions, not only their names. This is
  // intentionally read-only and fails closed on incompatible partial schemas.
  const { rows: repairedColumnRows } = await client.query(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'publication_jobs' AND column_name = 'confirmed_at')
          OR (table_name = 'publication_jobs' AND column_name = 'tiktok_approval')
          OR (table_name = 'media_assets' AND column_name = 'duration_seconds')
          OR (table_name = 'campaigns' AND column_name = 'is_test')
          OR (table_name = 'autonomous_runs' AND column_name = 'is_test')
          OR (table_name = 'autonomous_action_outcomes' AND column_name = 'recovery_quality_score')
          OR (table_name = 'provider_events' AND column_name = 'processing_started_at')
          OR (table_name = 'provider_events' AND column_name = 'retry_count')
          OR (table_name = 'provider_events' AND column_name = 'next_attempt_at'))`
  );
  const repairedColumns = new Map(repairedColumnRows.map((row) => [
    `${row.table_name}.${row.column_name}`, row
  ]));
  for (const [key, expected] of [
    ["publication_jobs.confirmed_at", { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES" }],
    ["publication_jobs.tiktok_approval", { data_type: "jsonb", udt_name: "jsonb", is_nullable: "YES" }],
    ["media_assets.duration_seconds", { data_type: "integer", udt_name: "int4", is_nullable: "YES" }],
    ["campaigns.is_test", { data_type: "boolean", udt_name: "bool", is_nullable: "NO" }],
    ["autonomous_runs.is_test", { data_type: "boolean", udt_name: "bool", is_nullable: "NO" }],
    ["autonomous_action_outcomes.recovery_quality_score", { data_type: "real", udt_name: "float4", is_nullable: "NO" }],
    ["provider_events.processing_started_at", { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES" }],
    ["provider_events.retry_count", { data_type: "integer", udt_name: "int4", is_nullable: "NO" }],
    ["provider_events.next_attempt_at", { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES" }]
  ]) {
    if (pendingSchemaColumns.has(key)) continue;
    const actual = repairedColumns.get(key);
    if (!actual) {
      errors.push(`Missing required column definition: ${key}.`);
      continue;
    }
    for (const [property, value] of Object.entries(expected)) {
      if (actual[property] !== value) {
        errors.push(`Incompatible definition for ${key}: expected ${property}=${value}, found ${actual[property]}.`);
      }
    }
    if (key === "campaigns.is_test" || key === "autonomous_runs.is_test") {
      if (!actual.column_default || !actual.column_default.toLowerCase().includes("false")) {
        errors.push(`${key} must have a false default; found ${actual.column_default}.`);
      }
    }
    if (key === "autonomous_action_outcomes.recovery_quality_score") {
      if (!actual.column_default || !actual.column_default.includes("0")) {
        errors.push(`${key} must have a zero default; found ${actual.column_default}.`);
      }
    }
    if (key === "provider_events.retry_count") {
      if (!actual.column_default || !actual.column_default.includes("0")) {
        errors.push(`${key} must have a zero default; found ${actual.column_default}.`);
      }
    }
  }

  const { rows: contentProductColumnRows } = await client.query(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'content_products'`
  );
  const contentProductColumns = new Map(contentProductColumnRows.map((row) => [row.column_name, row]));
  const expectedContentProductColumns = {
    content_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "NO" },
    product_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "NO" },
    affiliate_offer_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "YES" },
    position: { data_type: "integer", udt_name: "int4", is_nullable: "NO", defaultIncludes: "0" },
    role: { data_type: "character varying", udt_name: "varchar", is_nullable: "NO", defaultIncludes: "recommendation" },
    created_at: { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "NO" }
  };
  for (const [column, expected] of Object.entries(expectedContentProductColumns)) {
    const actual = contentProductColumns.get(column);
    if (!actual) {
      errors.push(`content_products is missing required column ${column}.`);
      continue;
    }
    for (const [property, value] of Object.entries(expected)) {
      if (property === "defaultIncludes") {
        if (!actual.column_default?.includes(value)) {
          errors.push(`content_products.${column} has unexpected default: ${actual.column_default}.`);
        }
      } else if (actual[property] !== value) {
        errors.push(`content_products.${column} expected ${property}=${value}, found ${actual[property]}.`);
      }
    }
  }

  const { rows: contentProductConstraints } = await client.query(
    `SELECT c.conname, c.contype, pg_get_constraintdef(c.oid, true) AS definition,
            tn.nspname AS referenced_schema, t.relname AS referenced_table
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace rn ON rn.oid = r.relnamespace
       LEFT JOIN pg_class t ON t.oid = c.confrelid
       LEFT JOIN pg_namespace tn ON tn.oid = t.relnamespace
      WHERE rn.nspname = 'public' AND r.relname = 'content_products' AND c.contype IN ('f', 'u', 'p')`
  );

  // Migration 0061 requires composite primary keys on both link tables.
  // A UNIQUE constraint alone is not equivalent for schema-contract purposes.
  const { rows: compositePrimaryKeyRows } = await client.query(
    `SELECT r.relname AS table_name,
            array_agg(a.attname::text ORDER BY k.ordinality)::text[] AS columns
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
       JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
       JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.attnum
      WHERE n.nspname = 'public'
        AND c.contype = 'p'
        AND r.relname = ANY($1::text[])
      GROUP BY r.relname`,
    [[ "campaign_offers", "content_products" ]]
  );
  const compositePrimaryKeys = new Map(
    compositePrimaryKeyRows.map((row) => [row.table_name, row.columns])
  );
  for (const [table, expectedColumns] of [
    ["campaign_offers", ["campaign_id", "affiliate_offer_id"]],
    ["content_products", ["content_id", "product_id"]]
  ]) {
    const actualColumns = compositePrimaryKeys.get(table);
    if (!actualColumns || JSON.stringify(actualColumns) !== JSON.stringify(expectedColumns)) {
      errors.push(
        `Expected public.${table} primary key (${expectedColumns.join(", ")}); found ${actualColumns ? `(${actualColumns.join(", ")})` : "no primary key"}.`
      );
    }
  }
  const normalizeConstraintDefinition = (definition) =>
    definition.toLowerCase().replaceAll('"', "").replace(/\s+/g, " ").trim();
  const hasForeignKey = (column, table) => contentProductConstraints.some((constraint) =>
    constraint.contype === "f" &&
    constraint.referenced_schema === "public" &&
    constraint.referenced_table === table &&
    normalizeConstraintDefinition(constraint.definition).includes(
      `foreign key (${column}) references ${table}(id)`
    )
  );
  for (const [column, table] of [["content_id", "content"], ["product_id", "products"], ["affiliate_offer_id", "affiliate_offers"]]) {
    if (!hasForeignKey(column, table)) {
      errors.push(`content_products.${column} is missing its expected foreign key to public.${table}(id).`);
    }
  }
  if (!contentProductConstraints.some((constraint) => {
    const definition = normalizeConstraintDefinition(constraint.definition);
    return (
      (constraint.contype === "u" && definition.includes("unique (content_id, product_id)")) ||
      (constraint.contype === "p" && definition.includes("primary key (content_id, product_id)"))
    );
  })) {
    errors.push("content_products is missing its unique or primary key constraint on (content_id, product_id).");
  }

  const { rows: contentProductIndexRows } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'content_products'`
  );
  const contentProductIndexDefs = new Map(contentProductIndexRows.map((row) => [
    row.indexname, normalizeConstraintDefinition(row.indexdef)
  ]));
  for (const [name, requiredColumns] of [
    ["content_products_product_idx", "(product_id)"],
    ["content_products_offer_idx", "(affiliate_offer_id)"],
    ["content_products_content_position_idx", "(content_id, position)"]
  ]) {
    const definition = contentProductIndexDefs.get(name);
    if (!definition || !definition.includes(requiredColumns)) {
      errors.push(`Missing or incompatible index definition for ${name}; expected columns ${requiredColumns}.`);
    }
  }

  // The test-data retention migration must create indexes on the intended
  // tables and ordered columns, not merely reuse the expected index names.
  const { rows: testDataIndexRows } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname = ANY($1::text[])`,
    [["campaigns_test_created_idx", "autonomous_runs_test_created_idx"]]
  );
  const testDataIndexDefs = new Map(testDataIndexRows.map((row) => [
    row.indexname, normalizeConstraintDefinition(row.indexdef)
  ]));
  for (const [name, table] of [
    ["campaigns_test_created_idx", "campaigns"],
    ["autonomous_runs_test_created_idx", "autonomous_runs"]
  ]) {
    if (pendingSchemaIndexes.has(name)) continue;
    const definition = testDataIndexDefs.get(name);
    if (!definition || !definition.includes(`on public.${table} using btree (is_test, created_at)`)) {
      errors.push(`Missing or incompatible index definition for ${name}; expected public.${table}(is_test, created_at).`);
    }
  }

  // Provider-event worker indexes are part of the runtime schema contract.
  // Missing retry/lease migrations must be reported before the worker queries these columns.
  const providerEventIndexContracts = [
    ["provider_events_processing_idx", "provider_events", "(status, processing_started_at)"],
    ["provider_events_retry_idx", "provider_events", "(status, next_attempt_at, received_at)"]
  ].filter(([name]) => !pendingSchemaIndexes.has(name));
  const { rows: providerEventIndexRows } = await client.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])",
    [providerEventIndexContracts.map(([name]) => name)]
  );
  const providerEventIndexDefinitions = new Map(providerEventIndexRows.map((row) => [
    row.indexname,
    row.indexdef.toLowerCase().replaceAll('"', "").replace(/\s+/g, " ").trim()
  ]));
  for (const [name, table, requiredDefinition] of providerEventIndexContracts) {
    const definition = providerEventIndexDefinitions.get(name);
    if (!definition || !definition.includes(`on public.${table} using btree ${requiredDefinition}`)) {
      errors.push(`Missing or incompatible provider-event index definition for ${name}; expected public.${table} ${requiredDefinition}.`);
    }
  }

  // Verify media indexes by their owning table and ordered key columns, not just by name.
  const mediaIndexContracts = [
    ["product_media_assets_product_hash_unique", "product_media_assets", "(product_id, sha256)"],
    ["product_media_assets_bucket_key_unique", "product_media_assets", "(bucket, object_key)"],
    ["product_media_assets_product_kind_idx", "product_media_assets", "(product_id, kind, created_at desc)"],
    ["product_media_assets_source_candidate_unique", "product_media_assets", "(source_candidate_id) where (source_candidate_id is not null)"],
    ["product_media_candidates_product_provider_hash_unique", "product_media_candidates", "(product_id, provider, candidate_hash)"],
    ["media_assets_reference_source_idx", "media_assets", "(source, reference)"],
    ["product_media_assets_identity_status_idx", "product_media_assets", "(identity_status, product_id)"],
    ["product_media_assets_rights_status_idx", "product_media_assets", "(rights_status, product_id)"],
    ["product_media_assets_deletion_status_created_idx", "product_media_assets", "(deletion_status, created_at)"],
    ["product_media_assets_cleanup_due_idx", "product_media_assets", "(deletion_status, storage_cleanup_next_attempt_at, storage_cleanup_lease_until, deleted_at)"],
    ["product_media_candidates_product_review_idx", "product_media_candidates", "(product_id, review_status, created_at desc)"],
    ["product_media_candidates_product_kind_review_idx", "product_media_candidates", "(product_id, media_kind, review_status)"],
    ["product_media_candidate_review_audits_candidate_created_idx", "product_media_candidate_review_audits", "(candidate_id, created_at desc)"],
    ["product_media_candidate_review_audits_product_created_idx", "product_media_candidate_review_audits", "(product_id, created_at desc)"],
    ["product_media_identity_audits_asset_created_idx", "product_media_identity_audits", "(asset_id, created_at desc)"],
    ["product_media_identity_audits_product_created_idx", "product_media_identity_audits", "(product_id, created_at desc)"],
    ["product_media_rights_audits_asset_created_idx", "product_media_rights_audits", "(asset_id, created_at desc)"],
    ["product_media_rights_audits_product_created_idx", "product_media_rights_audits", "(product_id, created_at desc)"],
    ["product_media_deletion_audits_asset_created_idx", "product_media_deletion_audits", "(asset_id, created_at desc)"],
    ["product_media_provider_cooldowns_paused_until_idx", "product_media_provider_cooldowns", "(paused_until)"]
  ].filter(([name]) => !pendingSchemaIndexes.has(name));
  const { rows: mediaIndexRows } = await client.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])",
    [mediaIndexContracts.map(([name]) => name)]
  );
  const mediaIndexDefinitions = new Map(mediaIndexRows.map((row) => [
    row.indexname,
    row.indexdef.toLowerCase().replaceAll('"', "").replace(/\s+/g, " ").trim()
  ]));
  for (const [name, table, requiredDefinition] of mediaIndexContracts) {
    const definition = mediaIndexDefinitions.get(name);
    if (!definition || !definition.includes(`on public.${table} using btree ${requiredDefinition}`)) {
      errors.push(`Missing or incompatible media index definition for ${name}; expected public.${table} ${requiredDefinition}.`);
    }
  }

  const { rows: migrationTableRows } = await client.query(
    "SELECT table_schema FROM information_schema.tables WHERE table_name = '__drizzle_migrations' ORDER BY table_schema"
  );
  if (migrationTableRows.length !== 1) {
    errors.push(`Expected exactly one Drizzle migration ledger table, found ${migrationTableRows.length}; refusing to select a schema implicitly.`);
  } else if (migrationTableRows[0].table_schema !== "drizzle") {
    errors.push(`Expected Drizzle migration ledger in schema "drizzle", found schema "${migrationTableRows[0].table_schema}".`);
  } else {
    const migrationSchema = migrationTableRows[0].table_schema.replaceAll('"', '""');
    const { rows: migrationRows } = await client.query(
      `SELECT id, hash, created_at FROM "${migrationSchema}"."__drizzle_migrations" ORDER BY id ASC`
    );

    const appliedTimestamps = new Set();
    for (const row of migrationRows) {
      const timestamp = Number(row.created_at);
      if (!Number.isSafeInteger(timestamp)) {
        errors.push(`Ledger row id=${row.id} has invalid created_at timestamp ${row.created_at}.`);
        continue;
      }
      if (appliedTimestamps.has(timestamp)) {
        errors.push(`Ledger contains duplicate created_at timestamp ${timestamp}.`);
        continue;
      }
      appliedTimestamps.add(timestamp);

      const tracked = trackedMigrationHashes.get(timestamp);
      if (!tracked) {
        errors.push(`Ledger row id=${row.id} has timestamp ${timestamp}, which is absent from the checked-out migration journal.`);
        continue;
      }
      if (!tracked.hashes.has(row.hash)) {
        errors.push(`Hash mismatch for ${tracked.tag} at timestamp ${timestamp}: ledger hash does not match the checked-out SQL file under LF or CRLF line endings.`);
      }
    }

    const missingMigrations = [...migrationByTimestamp.entries()]
      .filter(([timestamp]) => !appliedTimestamps.has(timestamp))
      .map(([, migration]) => migration.tag);
    const { pendingMigrations, historicalMissingMigrations } = classifyMigrationLedger({
      trackedMigrations,
      appliedTimestamps
    });
    pendingSuffixTags = pendingMigrations.map((migration) => migration.tag);
    if (allowPendingSuffix && process.env.MIGRATION_PREFLIGHT_PENDING_TAGS !== undefined) {
      const suppliedTags = [...pendingMigrationTags].sort();
      const classifiedTags = [...pendingSuffixTags].sort();
      if (JSON.stringify(suppliedTags) !== JSON.stringify(classifiedTags)) {
        errors.push("Preflight pending migration tag handoff does not match the checked-out journal and live ledger.");
      }
    }

    // Production's audited ledger has historical gaps for 0056/0057. Accept
    // those two exact gaps only when the forward-only 0059 reconciliation is
    // recorded, its SQL hash passed the check above, and every required schema
    // object is present. This does not insert or fabricate historical ledger rows.
    const compensationTag = "0059_reconcile_missing_tiktok_and_content_products";
    const compensationMigration = trackedMigrations.find((migration) => migration.tag === compensationTag);
    const compensationTimestamp = compensationMigration ? Number(compensationMigration.when) : null;
    const compensationLedgerRow = migrationRows.find(
      (row) => Number(row.created_at) === compensationTimestamp
    );
    const compensationHashMatches = Boolean(
      compensationLedgerRow &&
      trackedMigrationHashes.get(compensationTimestamp)?.hashes.has(compensationLedgerRow.hash)
    );
    // A compensation is valid only if every schema-definition assertion above passed,
    // not merely when the expected object names exist. Any prior verifier error fails closed.
    // Validate only the schema objects owned by the 0059 reconciliation here.
    // The 0060 test-marker columns/indexes are checked separately and must not
    // invalidate proof that 0059 compensated the exact historical 0056/0057 gap.
    const expectedReconciliationColumns = [
      ["publication_jobs.confirmed_at", { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES" }],
      ["publication_jobs.tiktok_approval", { data_type: "jsonb", udt_name: "jsonb", is_nullable: "YES" }],
      ["media_assets.duration_seconds", { data_type: "integer", udt_name: "int4", is_nullable: "YES" }]
    ];
    const reconciliationColumnsPresent = expectedReconciliationColumns.every(([key, expected]) => {
      const actual = repairedColumns.get(key);
      return Boolean(actual) && Object.entries(expected).every(([property, value]) => actual[property] === value);
    });
    const reconciliationContentProductColumnsPresent = Object.entries({
      content_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "NO" },
      product_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "NO" },
      affiliate_offer_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "YES" },
      position: { data_type: "integer", udt_name: "int4", is_nullable: "NO", defaultIncludes: "0" },
      role: { data_type: "character varying", udt_name: "varchar", is_nullable: "NO", defaultIncludes: "recommendation" },
      created_at: { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "NO" }
    }).every(([column, expected]) => {
      const actual = contentProductColumns.get(column);
      if (!actual) return false;
      return Object.entries(expected).every(([property, value]) => {
        if (property === "defaultIncludes") return actual.column_default?.includes(value) ?? false;
        return actual[property] === value;
      });
    });
    const reconciliationForeignKeysPresent = [
      ["content_id", "content"],
      ["product_id", "products"],
      ["affiliate_offer_id", "affiliate_offers"]
    ].every(([column, table]) => hasForeignKey(column, table));
    const reconciliationUniqueConstraintPresent = contentProductConstraints.some((constraint) => {
      const definition = normalizeConstraintDefinition(constraint.definition);
      return (
        (constraint.contype === "u" && definition.includes("unique (content_id, product_id)")) ||
        (constraint.contype === "p" && definition.includes("primary key (content_id, product_id)"))
      );
    });
    const reconciliationIndexesPresent = [
      ["content_products_product_idx", "(product_id)"],
      ["content_products_offer_idx", "(affiliate_offer_id)"],
      ["content_products_content_position_idx", "(content_id, position)"]
    ].every(([name, requiredColumns]) => {
      const definition = contentProductIndexDefs.get(name);
      return Boolean(definition) && definition.includes(requiredColumns);
    });
    const schemaObjectsPresent =
      actualTables.has("publication_jobs") &&
      actualTables.has("media_assets") &&
      actualTables.has("content_products") &&
      compensationHashMatches &&
      reconciliationColumnsPresent &&
      reconciliationContentProductColumnsPresent &&
      reconciliationForeignKeysPresent &&
      reconciliationUniqueConstraintPresent &&
      reconciliationIndexesPresent;
    const forwardRepairTag = "0069_forward_repair_missing_tiktok_and_content_products";
    const forwardRepairMigration = trackedMigrations.find((migration) => migration.tag === forwardRepairTag);
    const forwardRepairTimestamp = forwardRepairMigration ? Number(forwardRepairMigration.when) : null;
    const forwardRepairLedgerRow = migrationRows.find(
      (row) => Number(row.created_at) === forwardRepairTimestamp
    );
    const forwardRepairHashMatches = Boolean(
      forwardRepairLedgerRow &&
      trackedMigrationHashes.get(forwardRepairTimestamp)?.hashes.has(forwardRepairLedgerRow.hash)
    );
    const compensatedTags = findCompensatedMigrationGaps({
      missingMigrations: historicalMissingMigrations.map((migration) => migration.tag),
      compensationTimestamp,
      appliedTimestamps,
      schemaObjectsPresent: schemaObjectsPresent && forwardRepairHashMatches,
      forwardRepairTimestamp
    });

    const missingMigrationsToReject = [
      ...historicalMissingMigrations.map((migration) => migration.tag),
      ...(allowPendingSuffix ? [] : pendingMigrations.map((migration) => migration.tag))
    ];
    const uncompensatedMigrations = missingMigrationsToReject.filter((tag) => !compensatedTags.has(tag));
    if (uncompensatedMigrations.length > 0) {
      errors.push(`Journal migrations missing from the database ledger without an approved compensation: ${uncompensatedMigrations.join(", ")}.`);
    }

    const acceptedPendingCount = allowPendingSuffix ? pendingMigrations.length : 0;
    const expectedLedgerRows = trackedMigrations.length - compensatedTags.size - acceptedPendingCount;
    if (migrationRows.length !== expectedLedgerRows) {
      errors.push(`Drizzle migration ledger contains ${migrationRows.length} rows; expected ${expectedLedgerRows} rows for ${trackedMigrations.length} journal entries and ${compensatedTags.size} explicitly compensated historical gaps.`);
    }
    if (compensatedTags.size > 0) {
      console.warn(`Historical migration ledger gaps explicitly compensated by verified forward repairs: ${[...compensatedTags].join(", ")}. Original ledger history remains unchanged.`);
    }
  }
  // Supabase keeps its own migration ledger separately from Drizzle's ledger.
  // Inspect it when available so duplicate migration names are visible during
  // verification without changing either ledger or blocking unrelated local DBs.
  const { rows: supabaseLedgerPresence } = await client.query(
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations') AS present"
  );
  if (supabaseLedgerPresence[0]?.present) {
    const { rows: supabaseMigrationRows } = await client.query(
      `SELECT name, version
         FROM supabase_migrations.schema_migrations
        WHERE name IS NOT NULL AND btrim(name) <> ''
        ORDER BY name, version`
    );
    const duplicateNames = findDuplicateSupabaseMigrationNames(supabaseMigrationRows);
    if (duplicateNames.length > 0) {
      console.warn("WARNING: Supabase migration ledger contains repeated migration names; review versions before future schema changes.");
      for (const duplicate of duplicateNames) {
        console.warn(JSON.stringify(duplicate));
      }
    }
  }

} finally {
  await client.end();
}

if (errors.length > 0) {
  throw new Error(`PostgreSQL schema and Drizzle migration ledger verification failed:\n- ${errors.join("\n- ")}`);
}

if (allowPendingSuffix) {
  console.log(
    `PostgreSQL schema and Drizzle migration preflight verified (${trackedMigrations.length} journal entries; ${pendingSuffixTags.length} newer pending migration(s) allowed after full schema-contract verification).`
  );
} else {
  console.log(`PostgreSQL schema and Drizzle migration ledger verified (${trackedMigrations.length} migrations; timestamp-based hash matching passed).`);
}