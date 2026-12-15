import type { LocalProductMediaStorage } from "./local-product-media-storage.js";

export interface LocalMediaOrphanRepository {
  listLocalVolumeObjectKeys(limit: number): Promise<{ keys: string[]; truncated: boolean }>;
}

export interface LocalMediaOrphanDryRunOptions {
  limit?: number;
  minimumAgeMs?: number;
  now?: Date;
}

export interface LocalMediaOrphanDryRunReport {
  mode: "dry_run";
  status: "complete" | "incomplete" | "storage_unavailable";
  scannedEntries: number;
  knownDatabaseKeys: number;
  truncated: boolean;
  findings: Array<{
    key: string;
    byteSize: number;
    modifiedAt: string;
    classification: "orphan_candidate" | "too_young" | "known" | "unsafe_entry" | "unclassified";
  }>;
  deletionPerformed: false;
}

const OPAQUE_LOCAL_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp|mp4)$/i;

/**
 * Produces a bounded, read-only report. It deliberately has no deletion method:
 * an incomplete inventory can never classify files as orphan candidates.
 */
export class LocalMediaOrphanDryRun {
  constructor(
    private readonly storage: Pick<LocalProductMediaStorage, "listInventory">,
    private readonly repository: LocalMediaOrphanRepository
  ) {}

  async run(options: LocalMediaOrphanDryRunOptions = {}): Promise<LocalMediaOrphanDryRunReport> {
    const limit = options.limit ?? 1_000;
    const minimumAgeMs = options.minimumAgeMs ?? 30 * 24 * 60 * 60 * 1_000;
    const now = options.now ?? new Date();
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1_000) {
      throw new Error("Orphan dry-run limit must be between 1 and 1000.");
    }
    if (!Number.isSafeInteger(minimumAgeMs) || minimumAgeMs < 24 * 60 * 60 * 1_000) {
      throw new Error("Orphan dry-run minimum age must be at least 24 hours.");
    }
    if (!Number.isFinite(now.getTime())) throw new Error("Orphan dry-run clock is invalid.");

    const inventory = await this.storage.listInventory(limit);
    if (!inventory.rootAvailable) {
      return {
        mode: "dry_run", status: "storage_unavailable", scannedEntries: 0,
        knownDatabaseKeys: 0, truncated: false, findings: [], deletionPerformed: false
      };
    }
    if (inventory.truncated) {
      return {
        mode: "dry_run",
        status: "incomplete",
        scannedEntries: inventory.entries.length,
        knownDatabaseKeys: 0,
        truncated: true,
        findings: inventory.entries.map((entry) => ({
          key: entry.key,
          byteSize: entry.byteSize,
          modifiedAt: entry.modifiedAt.toISOString(),
          classification: !entry.regularFile || !OPAQUE_LOCAL_KEY.test(entry.key) ? "unsafe_entry" as const : "unclassified" as const
        })),
        deletionPerformed: false
      };
    }

    // Query the database only after the local inventory is known to be complete.
    const known = await this.repository.listLocalVolumeObjectKeys(limit);
    const truncated = known.truncated;
    const knownKeys = new Set(known.keys);
    const findings = inventory.entries.map((entry) => {
      let classification: LocalMediaOrphanDryRunReport["findings"][number]["classification"];
      if (!entry.regularFile || !OPAQUE_LOCAL_KEY.test(entry.key)) {
        classification = "unsafe_entry";
      } else if (knownKeys.has(entry.key)) {
        classification = "known";
      } else if (truncated) {
        classification = "unclassified";
      } else if (now.getTime() - entry.modifiedAt.getTime() >= minimumAgeMs) {
        classification = "orphan_candidate";
      } else {
        classification = "too_young";
      }
      return {
        key: entry.key,
        byteSize: entry.byteSize,
        modifiedAt: entry.modifiedAt.toISOString(),
        classification
      };
    });
    return {
      mode: "dry_run",
      status: truncated ? "incomplete" : "complete",
      scannedEntries: inventory.entries.length,
      knownDatabaseKeys: known.keys.length,
      truncated,
      findings,
      deletionPerformed: false
    };
  }
}
