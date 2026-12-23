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
  "story_publication_confirmations"
];
const expectedIndexes = [
  "tracking_links_campaign_idx", "products_marketplace_external_unique", "commissions_conversion_unique",
  "provider_events_account_external_unique", "provider_events_status_received_idx",
  "publication_jobs_idempotency_unique", "publication_jobs_due_idx",
  "publication_operations_provider_operation_unique", "media_assets_content_idx",
  "content_products_product_idx", "content_products_offer_idx", "content_products_content_position_idx",
  "campaigns_test_created_idx", "autonomous_runs_test_created_idx",
  "product_media_assets_product_hash_unique", "product_media_assets_bucket_key_unique", "product_media_assets_product_kind_idx",
  "content_published_product_published_at_idx"
];
const expectedColumns = [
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
  ["product_media_assets", "created_at"]
];

await client.connect();
try {
  // This verifier is also used as the production migration preflight. Keep every
  // catalog/ledger inspection read-only so a failed preflight cannot mutate data.
  await client.query("SET default_transaction_read_only = on");
  const { rows: tableRows } = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])",
    [expectedTables]
  );
  const actualTables = new Set(tableRows.map((row) => row.table_name));
  const expectedTablesToCheck = expectedTables.filter((table) => !pendingSchemaTables.has(table));
  const missingTables = expectedTablesToCheck.filter((table) => !actualTables.has(table));
  if (missingTables.length > 0) {
    errors.push(`Missing expected tables: ${missingTables.join(", ")}.`);
  }

  // Migration 0101 must leave Story confirmations protected by RLS and
  // explicitly accessible to the application runtime role.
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
      errors.push("story_publication_confirmations must have RLS enabled, an explicit affiliateos_runtime policy, and SELECT/INSERT/UPDATE/DELETE grants.");
    }
  }

  // Verify the Story confirmation table's actual column, primary-key, and
  // foreign-key contract whenever the table exists.
  if (actualTables.has("story_publication_confirmations")) {
    const { rows: storyColumnRows } = await client.query(
      `SELECT column_name, data_type, udt_name, is_nullable, character_maximum_length, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'story_publication_confirmations'`
    );
    const storyColumns = new Map(storyColumnRows.map((row) => [row.column_name, row]));
    const expectedStoryColumns = {
      content_id: { data_type: "uuid", udt_name: "uuid", is_nullable: "NO" },
      confirmed_at: { data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "NO" },
      source: { data_type: "character varying", udt_name: "varchar", is_nullable: "NO", character_maximum_length: 30 },
      external_story_id: { data_type: "character varying", udt_name: "varchar", is_nullable: "YES", character_maximum_length: 500 }
    };
    for (const [column, expected] of Object.entries(expectedStoryColumns)) {
      const actual = storyColumns.get(column);
      if (!actual) {
        errors.push(`story_publication_confirmations is missing required column ${column}.`);
        continue;
      }
      for (const [property, value] of Object.entries(expected)) {
        if (actual[property] !== value) {
          errors.push(`story_publication_confirmations.${column} expected ${property}=${value}, found ${actual[property]}.`);
        }
      }
      if (column === "source" &&
          !actual.column_default?.toLowerCase().includes("manual_operator")) {
        errors.push(`story_publication_confirmations.source must default to manual_operator; found ${actual.column_default}.`);
      }
    }

    const { rows: storyConstraintRows } = await client.query(
      `SELECT contype, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'public.story_publication_confirmations'::regclass`
    );
    const normalizeStoryConstraint = (definition) =>
      definition.toLowerCase().replaceAll('"', "").replace(/\\s+/g, " ").trim();
    const hasStoryPrimaryKey = storyConstraintRows.some((row) =>
      row.contype === "p" &&
      normalizeStoryConstraint(row.definition).includes("primary key (content_id)")
    );
    const hasStoryCascadeForeignKey = storyConstraintRows.some((row) => {
      const definition = normalizeStoryConstraint(row.definition);
      return row.contype === "f" &&
        definition.includes("foreign key (content_id) references content(id)") &&
        definition.includes("on delete cascade");
    });
    if (!hasStoryPrimaryKey) {
      errors.push("story_publication_confirmations must have PRIMARY KEY (content_id).");
    }
    if (!hasStoryCascadeForeignKey) {
      errors.push("story_publication_confirmations.content_id must reference public.content(id) ON DELETE CASCADE.");
    }
  }

  // Migration 0103 preserves mutable evaluation fields but removes runtime
  // DELETE permission from the decision-history table.
  if (!pendingMigrationTags.has("0103_autonomous_decision_audit_no_delete")) {
    const { rows: decisionAuditRows } = await client.query(
      "SELECT has_table_privilege('affiliateos_runtime', 'public.autonomous_decision_audits', 'DELETE') AS can_delete"
    );
    if (decisionAuditRows[0]?.can_delete !== false) {
      errors.push("affiliateos_runtime must not have DELETE privilege on autonomous_decision_audits after migration 0103.");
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

  // Verify the partial Public Shop index's target, key order, and predicate.
  // A missing index is allowed only while its exact creating migration is pending.
  const { rows: publicShopIndexRows } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname = 'content_published_product_published_at_idx'`
  );
  const publicShopIndex = publicShopIndexRows[0];
  if (publicShopIndex) {
    const definition = publicShopIndex.indexdef.toLowerCase().replaceAll('"', "").replace(/\\s+/g, " ").trim();
    if (!definition.includes("on public.content using btree (product_id, published_at)") ||
        !definition.includes("where") ||
        !definition.includes("status") ||
        !definition.includes("published") ||
        !definition.includes("published_at is not null")) {
      errors.push("content_published_product_published_at_idx has an incompatible target, key order, or partial predicate.");
    }
  } else if (!pendingSchemaIndexes.has("content_published_product_published_at_idx")) {
    errors.push("Missing required partial index content_published_product_published_at_idx.");
  }

  const { rows: columnRows } = await client.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND (table_name, column_name) IN (('publication_jobs', 'confirmed_at'), ('publication_jobs', 'tiktok_approval'), ('media_assets', 'duration_seconds'), ('campaigns', 'is_test'), ('autonomous_runs', 'is_test'), ('autonomous_action_outcomes', 'recovery_quality_score'), ('product_media_assets', 'id'), ('product_media_assets', 'product_id'), ('product_media_assets', 'kind'), ('product_media_assets', 'bucket'), ('product_media_assets', 'object_key'), ('product_media_assets', 'mime_type'), ('product_media_assets', 'byte_size'), ('product_media_assets', 'sha256'), ('product_media_assets', 'source_url'), ('product_media_assets', 'created_at'))"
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
          OR (table_name = 'autonomous_action_outcomes' AND column_name = 'recovery_quality_score'))`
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
    ["autonomous_action_outcomes.recovery_quality_score", { data_type: "real", udt_name: "float4", is_nullable: "NO" }]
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