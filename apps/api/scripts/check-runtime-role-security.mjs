import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("Refusing to run the runtime-role security guard outside a GitHub Actions CI runner.");
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
const parsedUrl = new URL(connectionString);
if (!["localhost", "127.0.0.1", "::1", "postgres"].includes(parsedUrl.hostname)) {
  throw new Error("Refusing to inspect non-local database host: " + parsedUrl.hostname);
}

const client = new Client({ connectionString });
await client.connect();
try {
  const identity = await client.query("SELECT current_database() AS database, current_user AS role");
  assert.equal(identity.rows[0]?.database, "affiliateos");
  assert.equal(identity.rows[0]?.role, "affiliateos");

  const roleResult = await client.query(
    "SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin, rolinherit, rolbypassrls " +
    "FROM pg_roles WHERE rolname = 'affiliateos_runtime'"
  );
  assert.equal(roleResult.rowCount, 1, "The runtime role must be created by migrations.");
  assert.deepEqual(roleResult.rows[0], {
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolcanlogin: false,
    rolinherit: false,
    rolbypassrls: false
  }, "The runtime role must be non-login until provisioned per environment, non-owner, non-superuser, and non-BYPASSRLS.");

  const tableResult = await client.query([
    "SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner) AS owner,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'SELECT') AS can_select,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'INSERT') AS can_insert,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'UPDATE') AS can_update,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'DELETE') AS can_delete,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'TRUNCATE') AS can_truncate,",
    "  has_table_privilege('affiliateos_runtime', c.oid, 'TRIGGER') AS can_trigger,",
    "  EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'",
    "    AND p.tablename = c.relname AND p.cmd = 'ALL'",
    "    AND 'affiliateos_runtime'::name = ANY(p.roles)",
    "    AND p.qual = 'true' AND p.with_check = 'true') AS has_runtime_policy",
    "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
    "WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname"
  ].join("\n"));
  assert.ok(tableResult.rows.length > 0, "Expected application tables in public schema.");
  const appendOnlyTables = new Set(["product_media_rights_audits", "product_media_candidate_review_audits", "product_media_identity_audits", "product_media_deletion_audits", "pre_media_eligibility_evidence"]);
  // Decision outcome/evaluation fields remain mutable, but application runtime
  // must never delete the historical decision record.
  const deleteRestrictedTables = new Set([...appendOnlyTables, "autonomous_decision_audits"]);
  assert.ok(
    tableResult.rows.some((table) => appendOnlyTables.has(table.relname)),
    "The append-only product media rights audit table must exist."
  );
  for (const table of tableResult.rows) {
    assert.equal(table.relrowsecurity, true, table.relname + " must have RLS enabled.");
    assert.notEqual(table.owner, "affiliateos_runtime", table.relname + " must not be owned by the runtime role.");
    assert.equal(table.can_select, true, table.relname + " must be readable by the runtime role.");
    assert.equal(table.can_insert, true, table.relname + " must be insertable by the runtime role.");
    const appendOnly = appendOnlyTables.has(table.relname);
    assert.equal(table.can_update, !appendOnly, table.relname + (appendOnly ? " must not be updatable by the runtime role." : " must be updatable by the runtime role."));
    const deleteRestricted = deleteRestrictedTables.has(table.relname);
    assert.equal(table.can_delete, !deleteRestricted, table.relname + (deleteRestricted ? " must not be deletable by the runtime role." : " must be deletable by the runtime role."));
    assert.equal(table.can_truncate, false, table.relname + " must not allow runtime TRUNCATE.");
    assert.equal(table.can_trigger, false, table.relname + " must not allow runtime TRIGGER privilege.");
    assert.equal(table.has_runtime_policy, true, table.relname + " must have the explicit runtime RLS policy.");
  }


  const auditTrigger = await client.query(
    "SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
    "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' " +
    "AND c.relname = 'product_media_rights_audits' AND t.tgname = 'product_media_rights_audits_append_only' " +
    "AND NOT t.tgisinternal) AS present"
  );
  assert.equal(auditTrigger.rows[0]?.present, true, "The rights audit table must have its append-only trigger.");

  const identityAuditTrigger = await client.query(
    "SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
    "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' " +
    "AND c.relname = 'product_media_identity_audits' AND t.tgname = 'product_media_identity_audits_append_only' " +
    "AND NOT t.tgisinternal) AS present"
  );
  assert.equal(identityAuditTrigger.rows[0]?.present, true, "The identity audit table must have its append-only trigger.");

  const deletionAuditTrigger = await client.query(
    "SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
    "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' " +
    "AND c.relname = 'product_media_deletion_audits' AND t.tgname = 'product_media_deletion_audits_append_only' " +
    "AND NOT t.tgisinternal) AS present"
  );
  assert.equal(deletionAuditTrigger.rows[0]?.present, true, "The deletion audit table must have its append-only trigger.");

  const deletionAuditFunctionSearchPath = await client.query(
    "SELECT COALESCE(array_to_string(p.proconfig, ','), '') AS settings " +
    "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
    "WHERE n.nspname = 'public' AND p.proname = 'prevent_product_media_deletion_audit_mutation' AND p.pronargs = 0"
  );
  assert.equal(deletionAuditFunctionSearchPath.rowCount, 1, "The append-only deletion audit trigger function must exist.");
  assert.ok(
    deletionAuditFunctionSearchPath.rows[0]?.settings.split(",").includes("search_path=pg_catalog"),
    "The append-only deletion audit trigger function must pin search_path to pg_catalog."
  );

  const mediaReferenceGuard = await client.query(
    "SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
    "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' " +
    "AND c.relname = 'media_assets' AND t.tgname = 'media_assets_require_active_product_media' " +
    "AND NOT t.tgisinternal) AS present"
  );
  assert.equal(mediaReferenceGuard.rows[0]?.present, true, "Media assets must reject references to tombstoned product media.");

  const dispatchSnapshotGuard = await client.query(
    "SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
    "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' " +
    "AND c.relname = 'publication_dispatch_reservations' AND t.tgname = 'publication_reservations_require_active_product_media' " +
    "AND NOT t.tgisinternal) AS present"
  );
  assert.equal(dispatchSnapshotGuard.rows[0]?.present, true, "Publication snapshots must reject tombstoned product media.");

  const referenceGuardFunctions = await client.query(
    "SELECT p.proname, COALESCE(array_to_string(p.proconfig, ','), '') AS settings " +
    "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
    "WHERE n.nspname = 'public' AND p.proname IN ('prevent_product_media_asset_reference_when_deleted', 'prevent_dispatch_snapshot_for_deleted_product_media')"
  );
  assert.equal(referenceGuardFunctions.rowCount, 2, "Both product media reference guard functions must exist.");
  for (const fn of referenceGuardFunctions.rows) {
    assert.ok(fn.settings.split(",").includes("search_path=pg_catalog"), "Product media reference guard functions must pin search_path to pg_catalog.");
  }

  const auditFunctionSearchPath = await client.query(
    "SELECT COALESCE(array_to_string(p.proconfig, ','), '') AS settings " +
    "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
    "WHERE n.nspname = 'public' AND p.proname = 'prevent_product_media_rights_audit_mutation' AND p.pronargs = 0"
  );
  assert.equal(auditFunctionSearchPath.rowCount, 1, "The append-only audit trigger function must exist.");
  assert.ok(
    auditFunctionSearchPath.rows[0]?.settings.split(",").includes("search_path=pg_catalog"),
    "The append-only audit trigger function must pin search_path to pg_catalog."
  );

  const identityAuditFunctionSearchPath = await client.query(
    "SELECT COALESCE(array_to_string(p.proconfig, ','), '') AS settings " +
    "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
    "WHERE n.nspname = 'public' AND p.proname = 'prevent_product_media_identity_audit_mutation' AND p.pronargs = 0"
  );
  assert.equal(identityAuditFunctionSearchPath.rowCount, 1, "The append-only identity audit trigger function must exist.");
  assert.ok(
    identityAuditFunctionSearchPath.rows[0]?.settings.split(",").includes("search_path=pg_catalog"),
    "The append-only identity audit trigger function must pin search_path to pg_catalog."
  );

  const schemaCreate = await client.query(
    "SELECT has_schema_privilege('affiliateos_runtime', 'public', 'CREATE') AS can_create"
  );
  assert.equal(schemaCreate.rows[0]?.can_create, false, "The runtime role must not create objects in public.");

  const defaults = await client.query([
    "SELECT d.defaclobjtype AS object_type, acl.privilege_type",
    "FROM pg_default_acl d",
    "CROSS JOIN LATERAL aclexplode(d.defaclacl) acl",
    "JOIN pg_roles grantee ON grantee.oid = acl.grantee",
    "WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)",
    "  AND d.defaclnamespace = 'public'::regnamespace",
    "  AND grantee.rolname = 'affiliateos_runtime'",
    "ORDER BY d.defaclobjtype, acl.privilege_type"
  ].join("\n"));
  const defaultPrivileges = new Set(defaults.rows.map((row) => row.object_type + ":" + row.privilege_type));
  for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    assert.ok(defaultPrivileges.has("r:" + privilege), "Future tables need runtime " + privilege + " by default.");
  }
  for (const privilege of ["USAGE", "SELECT", "UPDATE"]) {
    assert.ok(defaultPrivileges.has("S:" + privilege), "Future sequences need runtime " + privilege + " by default.");
  }

  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE affiliateos_runtime");
    const id = randomUUID();
    const inserted = await client.query(
      "INSERT INTO public.affiliates (id, name, email, status, created_at) " +
      "VALUES ($1, $2, $3, $4, now()) RETURNING id",
      [id, "CI runtime role fixture", "ci-runtime-" + id + "@example.invalid", "active"]
    );
    assert.equal(inserted.rowCount, 1, "Runtime role must be able to insert through RLS.");
    const updated = await client.query(
      "UPDATE public.affiliates SET status = 'inactive' WHERE id = $1 RETURNING id",
      [id]
    );
    assert.equal(updated.rowCount, 1, "Runtime role must be able to update through RLS.");
    const deleted = await client.query("DELETE FROM public.affiliates WHERE id = $1 RETURNING id", [id]);
    assert.equal(deleted.rowCount, 1, "Runtime role must be able to delete through RLS.");
  } finally {
    await client.query("ROLLBACK");
  }

  console.log("Runtime-role security guard passed: RLS and explicit policies cover all public tables; runtime has only table-scoped DML and no DDL, TRUNCATE, TRIGGER, or BYPASSRLS.");
} finally {
  await client.end();
}
