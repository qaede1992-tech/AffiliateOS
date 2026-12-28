import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";

if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("CI migration bootstrap is restricted to GitHub Actions.");
}

const migrationUrl = process.env.MIGRATION_DATABASE_URL;
if (!migrationUrl) throw new Error("MIGRATION_DATABASE_URL is required.");

const parsed = new URL(migrationUrl);
if (!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) || parsed.port !== "5432" || parsed.pathname !== "/affiliateos") {
  throw new Error("CI migration bootstrap only permits the ephemeral localhost:5432/affiliateos database.");
}

const pool = new Pool({ connectionString: migrationUrl, max: 1, connectionTimeoutMillis: 10000 });
try {
  const { rows } = await pool.query(`
    SELECT current_database() AS database_name,
           current_user AS role_name,
           role.rolsuper AS is_superuser,
           to_regclass('drizzle.__drizzle_migrations') AS ledger
    FROM pg_roles AS role
    WHERE role.rolname = current_user
  `);
  if (rows.length !== 1 || rows[0].database_name !== "affiliateos" || rows[0].role_name !== "affiliateos" || rows[0].is_superuser !== true) {
    throw new Error("CI migration bootstrap requires the dedicated superuser role affiliateos on the ephemeral affiliateos database.");
  }
  if (rows[0].ledger !== null) {
    throw new Error("CI migration bootstrap only initializes a fresh database with no Drizzle ledger.");
  }

  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL("../drizzle/", import.meta.url))
  });
  console.log("Fresh ephemeral CI database bootstrapped; subsequent migrations must use the guarded migration runner.");
} finally {
  await pool.end();
}
