import { eq, gt, sql } from "drizzle-orm";
import type { ProductMediaProviderCooldownRepository } from "../domain/product-media-provider-cooldown.js";
import { productMediaProviderCooldowns } from "./schema.js";

type DatabaseExecutor = any;

/** Persistent provider-wide circuit state shared by all API processes and restarts. */
export class DrizzleProductMediaProviderCooldownRepository implements ProductMediaProviderCooldownRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async findActive(providerKey: string, now: string) {
    const rows = await this.db.select({
      providerKey: productMediaProviderCooldowns.providerKey,
      pausedUntil: productMediaProviderCooldowns.pausedUntil,
      reason: productMediaProviderCooldowns.reason
    }).from(productMediaProviderCooldowns).where(
      sql`${productMediaProviderCooldowns.providerKey} = ${providerKey} AND ${productMediaProviderCooldowns.pausedUntil} > ${now}::timestamptz`
    ).limit(1);
    return rows[0];
  }

  async pause(input: { providerKey: string; pausedUntil: string; reason: string; now: string }): Promise<void> {
    await this.db.insert(productMediaProviderCooldowns).values({
      providerKey: input.providerKey,
      pausedUntil: input.pausedUntil,
      reason: input.reason,
      updatedAt: input.now
    }).onConflictDoUpdate({
      target: productMediaProviderCooldowns.providerKey,
      set: {
        pausedUntil: sql`GREATEST(${productMediaProviderCooldowns.pausedUntil}, excluded.paused_until)`,
        reason: input.reason,
        updatedAt: input.now
      }
    });
  }
}
