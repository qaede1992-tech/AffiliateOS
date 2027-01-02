export function classifyMigrationLedger({ trackedMigrations, appliedTimestamps }) {
  if (!Array.isArray(trackedMigrations) || trackedMigrations.length === 0) {
    throw new Error("Migration journal must contain at least one entry.");
  }
  if (!(appliedTimestamps instanceof Set) || appliedTimestamps.size === 0) {
    throw new Error("Production migration ledger is empty; refusing to run a production migration preflight.");
  }

  // Drizzle applies entries in journal order. Do not infer the applied prefix
  // from numeric timestamps: historical entries have been inserted with
  // non-monotonic `when` values, so a missing middle entry can have a timestamp
  // greater than a later applied entry.
  const journalIndexByTimestamp = new Map();
  for (const [index, migration] of trackedMigrations.entries()) {
    const timestamp = Number(migration.when);
    if (!Number.isSafeInteger(timestamp)) {
      throw new Error(`Migration ${migration.tag} has an invalid timestamp: ${migration.when}.`);
    }
    if (journalIndexByTimestamp.has(timestamp)) {
      throw new Error(`Journal timestamp ${timestamp} is duplicated.`);
    }
    journalIndexByTimestamp.set(timestamp, index);
  }

  const appliedIndexes = [];
  for (const timestamp of appliedTimestamps) {
    const index = journalIndexByTimestamp.get(Number(timestamp));
    if (index === undefined) {
      throw new Error(`Production migration ledger contains timestamp ${timestamp}, which is absent from the checked-out journal.`);
    }
    appliedIndexes.push(index);
  }

  const latestAppliedIndex = Math.max(...appliedIndexes);
  const latestAppliedTimestamp = Number(trackedMigrations[latestAppliedIndex].when);
  const missingMigrations = trackedMigrations.filter(
    (migration) => !appliedTimestamps.has(Number(migration.when))
  );
  const pendingMigrations = missingMigrations.filter(
    (migration) => journalIndexByTimestamp.get(Number(migration.when)) > latestAppliedIndex
  );
  const historicalMissingMigrations = missingMigrations.filter(
    (migration) => journalIndexByTimestamp.get(Number(migration.when)) <= latestAppliedIndex
  );

  return {
    pendingMigrations,
    historicalMissingMigrations,
    latestAppliedIndex,
    latestAppliedTimestamp
  };
}

export function findCompensatedHistoricalMigrationGaps({
  missingMigrations,
  appliedTimestamps,
  compensationTimestamp,
  forwardRepairTimestamp
}) {
  const legacyGapTags = [
    "0056_tiktok_publication_approval_and_media_duration",
    "0057_content_products_multi_product_story"
  ];
  const missing = new Set(missingMigrations);
  const compensated = new Set();

  const hasLegacyPair = legacyGapTags.every((tag) => missing.has(tag));
  if (
    hasLegacyPair &&
    compensationTimestamp !== null &&
    appliedTimestamps.has(compensationTimestamp)
  ) {
    for (const tag of legacyGapTags) compensated.add(tag);
  }

  const forwardRepairGapTag = "0067_reconcile_drifted_tiktok_and_content_products";
  if (
    missing.has(forwardRepairGapTag) &&
    forwardRepairTimestamp !== null &&
    appliedTimestamps.has(forwardRepairTimestamp)
  ) {
    compensated.add(forwardRepairGapTag);
  }

  return compensated;
}


export function getPendingMigrationSchemaExemptions(pendingMigrationTags) {
  const tables = new Set();
  const rlsTables = new Set();
  const columns = new Set();
  const indexes = new Set();
  const exemptions = {
    // Migration 0060 is intentionally pending in the production-like CI
    // preflight simulation. Only its own schema objects may be absent before
    // the migrator runs; every other existing schema contract remains checked.
    "0060_test_data_retention_markers": {
      columns: ["campaigns.is_test", "autonomous_runs.is_test"],
      indexes: ["campaigns_test_created_idx", "autonomous_runs_test_created_idx"]
    },
    "0024_provider_event_processing_lease": {
      columns: ["provider_events.processing_started_at"],
      indexes: ["provider_events_processing_idx"]
    },
    "0054_provider_event_retry_backoff": {
      columns: ["provider_events.retry_count", "provider_events.next_attempt_at"],
      indexes: ["provider_events_retry_idx"]
    },
    "0088_affiliate_offers_verification_cursor_index": {
      tables: [], columns: [], indexes: ["affiliate_offers_verification_cursor_idx"]
    },
    "0071_product_media_rights_provenance": { tables: [], columns: ["product_media_assets.source_publisher", "product_media_assets.rights_status", "product_media_assets.rights_basis", "product_media_assets.rights_evidence_url", "product_media_assets.rights_verified_at"], indexes: ["product_media_assets_rights_status_idx"] },
    "0072_product_media_rights_audit": { tables: ["product_media_rights_audits"], columns: ["product_media_rights_audits.id", "product_media_rights_audits.asset_id", "product_media_rights_audits.product_id", "product_media_rights_audits.actor_id", "product_media_rights_audits.actor_role", "product_media_rights_audits.action", "product_media_rights_audits.reason", "product_media_rights_audits.previous_rights_status", "product_media_rights_audits.new_rights_status", "product_media_rights_audits.rights_basis", "product_media_rights_audits.rights_evidence_url", "product_media_rights_audits.source_publisher", "product_media_rights_audits.created_at"], indexes: ["product_media_rights_audits_asset_created_idx", "product_media_rights_audits_product_created_idx"] },
    "0073_product_media_technical_metadata": { tables: [], columns: ["product_media_assets.width_px", "product_media_assets.height_px", "product_media_assets.duration_ms", "product_media_assets.has_audio"], indexes: [] },
    "0076_product_media_candidates": { tables: ["product_media_candidates"], columns: ["product_media_candidates.id", "product_media_candidates.product_id", "product_media_candidates.provider", "product_media_candidates.candidate_hash", "product_media_candidates.query", "product_media_candidates.title", "product_media_candidates.image_url", "product_media_candidates.landing_page_url", "product_media_candidates.creator", "product_media_candidates.creator_url", "product_media_candidates.license", "product_media_candidates.license_version", "product_media_candidates.license_url", "product_media_candidates.source_publisher", "product_media_candidates.identity_score", "product_media_candidates.identity_status", "product_media_candidates.identity_reasons", "product_media_candidates.review_status", "product_media_candidates.rights_status", "product_media_candidates.created_at", "product_media_candidates.updated_at"], indexes: ["product_media_candidates_product_review_idx", "product_media_candidates_product_provider_hash_unique"] },
    "0077_product_media_source_provenance": { tables: [], columns: ["product_media_assets.source_provider", "product_media_assets.source_candidate_id", "product_media_assets.source_landing_page_url", "product_media_assets.source_title", "product_media_assets.source_query", "product_media_assets.source_creator", "product_media_assets.source_creator_url", "product_media_assets.source_license", "product_media_assets.source_license_version", "product_media_assets.source_license_url"], indexes: [] },
    "0078_product_media_candidate_review_audit": { tables: ["product_media_candidate_review_audits"], columns: ["product_media_candidates.reviewed_by", "product_media_candidates.reviewed_at", "product_media_candidates.review_reason", "product_media_candidate_review_audits.id", "product_media_candidate_review_audits.candidate_id", "product_media_candidate_review_audits.product_id", "product_media_candidate_review_audits.actor_id", "product_media_candidate_review_audits.actor_role", "product_media_candidate_review_audits.action", "product_media_candidate_review_audits.reason", "product_media_candidate_review_audits.previous_status", "product_media_candidate_review_audits.new_status", "product_media_candidate_review_audits.created_at"], indexes: ["product_media_candidate_review_audits_candidate_created_idx", "product_media_candidate_review_audits_product_created_idx"] },
    "0079_product_media_candidate_asset_idempotency": { tables: [], columns: [], indexes: ["product_media_assets_source_candidate_unique"] },
    "0084_product_media_identity_review": { tables: ["product_media_identity_audits"], columns: ["product_media_assets.identity_status", "product_media_assets.identity_reviewed_by", "product_media_assets.identity_reviewed_at", "product_media_assets.identity_review_reason", "product_media_identity_audits.id", "product_media_identity_audits.asset_id", "product_media_identity_audits.product_id", "product_media_identity_audits.actor_id", "product_media_identity_audits.actor_role", "product_media_identity_audits.action", "product_media_identity_audits.reason", "product_media_identity_audits.previous_identity_status", "product_media_identity_audits.new_identity_status", "product_media_identity_audits.created_at"], indexes: ["product_media_assets_identity_status_idx", "product_media_identity_audits_asset_created_idx", "product_media_identity_audits_product_created_idx"] },
    "0087_product_media_discovery_cooldown": { tables: ["product_media_discovery_attempts"], columns: ["product_media_discovery_attempts.product_id", "product_media_discovery_attempts.fingerprint", "product_media_discovery_attempts.status", "product_media_discovery_attempts.next_retry_at", "product_media_discovery_attempts.updated_at"], indexes: [] },
    "0092_product_media_import_provenance": { tables: [], columns: ["product_media_assets.source_import_provider", "product_media_assets.source_import_reference", "product_media_assets.source_imported_at"], indexes: [] },
    "0091_product_media_video_candidates": { tables: [], columns: ["product_media_candidates.media_kind", "product_media_candidates.video_url"], indexes: ["product_media_candidates_product_kind_review_idx"] },
    "0096_product_media_identity_snapshot": { tables: [], columns: ["product_media_assets.product_identity_snapshot", "product_media_assets.product_identity_snapshot_hash", "product_media_identity_audits.product_identity_snapshot", "product_media_identity_audits.product_identity_snapshot_hash", "product_media_candidates.reviewed_product_identity_snapshot", "product_media_candidates.reviewed_product_identity_snapshot_hash", "product_media_candidate_review_audits.product_identity_snapshot", "product_media_candidate_review_audits.product_identity_snapshot_hash"], indexes: [] },
    "0097_product_media_candidate_source_metadata": { tables: [], columns: ["product_media_candidates.source_metadata"], indexes: [] },
    "0094_product_media_deletion_lifecycle": { tables: ["product_media_deletion_audits"], columns: ["product_media_assets.deletion_status", "product_media_assets.deleted_at", "product_media_assets.deleted_by", "product_media_assets.deletion_reason", "product_media_assets.storage_cleanup_completed_at", "product_media_deletion_audits.id", "product_media_deletion_audits.asset_id", "product_media_deletion_audits.product_id", "product_media_deletion_audits.actor_id", "product_media_deletion_audits.actor_role", "product_media_deletion_audits.reason", "product_media_deletion_audits.storage_backend", "product_media_deletion_audits.bucket", "product_media_deletion_audits.object_key", "product_media_deletion_audits.created_at"], indexes: ["product_media_assets_deletion_status_created_idx", "product_media_deletion_audits_asset_created_idx"] },
    "0095_product_media_deletion_reference_guards": { tables: [], columns: ["product_media_assets.storage_cleanup_attempts", "product_media_assets.storage_cleanup_next_attempt_at", "product_media_assets.storage_cleanup_lease_until", "product_media_assets.storage_cleanup_last_error"], indexes: ["product_media_assets_cleanup_due_idx", "media_assets_reference_source_idx", "publication_dispatch_reservations_media_assets_gin_idx"] },
    "0098_product_media_provider_cooldowns": { tables: ["product_media_provider_cooldowns"], columns: ["product_media_provider_cooldowns.provider_key", "product_media_provider_cooldowns.paused_until", "product_media_provider_cooldowns.reason", "product_media_provider_cooldowns.updated_at"], indexes: ["product_media_provider_cooldowns_paused_until_idx"] },
    "0100_instagram_story_manual_confirmations": { tables: ["story_publication_confirmations"], rlsTables: [], columns: [], indexes: [] },
    "0101_story_publication_confirmations_runtime_rls": { tables: [], rlsTables: ["story_publication_confirmations"], columns: [], indexes: [] }
  };

  for (const tag of pendingMigrationTags ?? []) {
    const exemption = exemptions[tag];
    if (!exemption) continue;
    for (const table of exemption.tables ?? []) tables.add(table);
    for (const table of exemption.rlsTables ?? []) rlsTables.add(table);
    for (const column of exemption.columns ?? []) columns.add(column);
    for (const index of exemption.indexes ?? []) indexes.add(index);
  }

  return { tables, rlsTables, columns, indexes };
}
