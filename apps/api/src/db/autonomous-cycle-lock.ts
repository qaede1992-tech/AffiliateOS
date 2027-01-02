import type { Pool, PoolClient } from "pg";
import type { AutonomousCycleLock } from "../domain/autonomous-cycle-lock.js";

/**
 * Uses a PostgreSQL session-level advisory lock so multiple API instances cannot
 * execute the same autonomous cycle concurrently. The checked-out connection is
 * retained until release because advisory locks are scoped to a DB session.
 */
export class PostgresAutonomousCycleLock implements AutonomousCycleLock {
  private readonly clients = new Map<string, PoolClient>();

  constructor(private readonly pool: Pool) {}

  async tryAcquire(key: string): Promise<boolean> {
    if (this.clients.has(key)) return false;

    const client = await this.pool.connect();
    try {
      const result = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        [key]
      );
      if (!result.rows[0]?.locked) {
        client.release();
        return false;
      }
      this.clients.set(key, client);
      return true;
    } catch (error) {
      // A client whose query failed may be in a broken protocol/connection state.
      // Pass the error to pg so the pool destroys it instead of reusing it.
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  async release(key: string): Promise<void> {
    const client = this.clients.get(key);
    if (!client) return;
    this.clients.delete(key);
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    } catch (error) {
      // Unlock failure means the session cannot be trusted. Destroy it so a
      // broken client is never returned to the pool with uncertain lock state.
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    client.release();
  }
}
