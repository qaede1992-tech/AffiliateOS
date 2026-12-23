# Staging database migration runbook: 0100–0103

> **Read-only audit snapshot — 2026-12-23.** The AffiliateOS-Staging Supabase project (`vjevwdgkcywwnedumtsi`) was inspected with SELECT-only queries. The database is `postgres`; the Drizzle ledger contains 96 rows and its latest row is ID 96, corresponding to migration 0099 in the reviewed branch. `story_publication_confirmations` and `content_published_product_published_at_idx` are absent. `affiliateos_runtime` currently has DELETE privilege on `public.autonomous_decision_audits`. No migration or other database write was performed during this audit.
>
> This document is an operator checklist, not authorization to execute. PR #1127 remains Draft. Do not dispatch the manual workflow, merge the PR, deploy, or change Production without the user's explicit approval.

## Scope

The pending suffix reviewed for this change is limited to:

| Migration | Intended change | Postcondition |
|---|---|---|
| 0100 `instagram_story_manual_confirmations` | Create `public.story_publication_confirmations` | Table exists with expected columns and FK to `content(id)` |
| 0101 `story_publication_confirmations_runtime_rls` | Enable RLS and add explicit `affiliateos_runtime` policy and grants | RLS enabled; runtime policy exists; only expected runtime grants are present |
| 0102 `public_shop_published_content_index` | Add partial index for published content by product and publication date | `content_published_product_published_at_idx` exists with the expected definition |
| 0103 `autonomous_decision_audit_no_delete` | Revoke DELETE from `affiliateos_runtime` on decision audit history | Runtime can still SELECT/INSERT/UPDATE, but cannot DELETE |

The migration journal reviewed on the PR branch assigns these entries journal indexes 96–99. Recheck the exact journal, SQL hashes, branch head, and live ledger before any approved execution.

## Mandatory preflight

1. Confirm the target project ref is exactly `vjevwdgkcywwnedumtsi`, database is `postgres`, and the connection uses the existing Staging session pooler. Never print or paste the connection URL.
2. Confirm the protected GitHub environment `staging-migrations` contains the intended Staging-only `STAGING_DATABASE_URL`. Its pooler host, port, database, and project-specific username must match the workflow's identity guard.
3. Confirm the migration identity passes `run-migrations.mjs`'s role/ledger-owner preflight. Do not substitute the application runtime role.
4. Run `npm ci`, `npm run db:check`, and the read-only `npm run db:verify:pre-migrate` against the exact target and exact PR commit. The verifier must confirm all existing ledger hashes, the append-only pending suffix, and only the explicitly compensated historical gaps.
5. Recheck the current schema objects and privilege state listed above. Stop if the live ledger is no longer 96 rows ending at 0099, if any ledger hash differs, or if the schema is partially ahead/incompatible. The audit snapshot is not a substitute for a fresh preflight.
6. Establish and verify an appropriate Staging recovery point before DDL. Record where it is stored and who owns recovery. If no usable recovery point is available, do not dispatch.
7. Review the four SQL files and the exact workflow diff. Confirm no Production URL/secret can be selected by the workflow. Obtain explicit operator approval before dispatch.

## Execution controls

- The workflow is manual-only, requires the exact Staging project ref input, and uses the protected `staging-migrations` environment.
- Run one migration workflow at a time. The workflow has a concurrency group with cancellation disabled.
- The guarded runner must perform the read-only preflight again immediately before calling the Drizzle migrator, then run the applied-schema verifier.
- Do not use Supabase SQL Editor to execute these migration files or to insert/update Drizzle ledger rows manually.
- Do not change the migration order, rewrite old timestamps, delete ledger rows, or bypass hash validation.
- A green CI run uses disposable PostgreSQL and does not prove that the live Staging database has been migrated.

## Failure handling and recovery

**General rule: inspect first; never blindly retry or reverse DDL.** If the workflow fails at any point after the migration runner starts:

1. Stop further dispatches and deployments.
2. Preserve the sanitized workflow log and exact commit SHA. Do not copy credentials into the incident record.
3. Perform read-only inspection of the actual Staging ledger, the four target schema objects, RLS/policies, and the runtime privileges.
4. Compare the observed state with the migration files and Drizzle ledger. Determine which migration rows were recorded and which schema changes are present.
5. Have the database owner review the findings and approve a forward repair or recovery action. Do not manually mark a migration as applied.

### Migration-specific cautions

- **0100:** Do not drop `story_publication_confirmations` as a rollback shortcut. It may contain operator confirmations, and it references content with `ON DELETE CASCADE`. Preserve the table and rows; repair its schema forward if necessary.
- **0101:** Do not disable RLS or remove the runtime policy to make application errors disappear. Diagnose the exact policy/grant mismatch and correct it through a reviewed forward migration.
- **0102:** The index is an optimization, not business data. Do not drop it as an automatic rollback. If its definition is wrong or invalid, inspect `pg_index` and the query plan first, then obtain approval for a narrowly scoped repair.
- **0103:** Do not restore DELETE privilege merely because an application path fails. The intent is to preserve decision history. Find and correct the application path or create a reviewed forward migration; restoring DELETE requires separate explicit security approval.

If the migration runner completed but the final verifier failed, treat the database as potentially changed. Do not rerun the whole workflow until the ledger and schema have been reconciled. If a migration row exists but its expected schema is incomplete, stop and use a reviewed forward repair; never delete the ledger row to force a replay.

## Postflight acceptance criteria

After an explicitly approved workflow completes, independently verify:

- Ledger contains the four expected new entries, with hashes matching the exact checked-out SQL.
- `story_publication_confirmations` has the expected table definition and foreign key.
- RLS is enabled and the explicit runtime policy is present.
- The Public Shop partial index exists with the expected predicate and columns.
- `affiliateos_runtime` has no DELETE privilege on `autonomous_decision_audits`, while expected SELECT/INSERT/UPDATE privileges remain.
- `npm run db:verify:applied` passes against the same Staging target.
- Staging API readiness and focused Story/Public Shop smoke tests pass before any content publication is considered.

Do not publish content as part of this migration workflow. Do not alter TikTok behavior. Production remains outside the scope of this runbook.
