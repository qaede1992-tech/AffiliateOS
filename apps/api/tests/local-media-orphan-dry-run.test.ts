import assert from "node:assert/strict";
import test from "node:test";
import { LocalMediaOrphanDryRun } from "../src/domain/local-media-orphan-dry-run.js";

const old = new Date("2026-01-01T00:00:00.000Z");
const key = "123e4567-e89b-42d3-a456-426614174000.jpg";
const inventory = (entries: Array<{ key: string; byteSize: number; modifiedAt: Date; regularFile: boolean }>, truncated = false, rootAvailable = true) => ({
  listInventory: async () => ({ rootAvailable, truncated, entries })
});
const repository = (keys: string[], truncated = false) => ({
  listLocalVolumeObjectKeys: async () => ({ keys, truncated })
});

test("classifies only old, safe, untracked files as orphan candidates", async () => {
  const service = new LocalMediaOrphanDryRun(
    inventory([
      { key, byteSize: 12, modifiedAt: old, regularFile: true },
      { key: "223e4567-e89b-42d3-a456-426614174000.png", byteSize: 8, modifiedAt: new Date("2026-12-03T07:00:00Z"), regularFile: true },
      { key: "unknown.txt", byteSize: 2, modifiedAt: old, regularFile: true },
      { key: "323e4567-e89b-42d3-a456-426614174000.jpg", byteSize: 0, modifiedAt: old, regularFile: false }
    ]),
    repository(["123e4567-e89b-42d3-a456-426614174000.jpg"])
  );
  const report = await service.run({ now: new Date("2026-12-03T08:00:00Z") });
  assert.equal(report.status, "complete");
  assert.deepEqual(report.findings.map((item) => item.classification), ["known", "too_young", "unsafe_entry", "unsafe_entry"]);
  assert.equal(report.deletionPerformed, false);
});

test("never classifies possible orphans when either inventory is truncated", async () => {
  for (const [store, repo] of [
    [inventory([{ key, byteSize: 12, modifiedAt: old, regularFile: true }], true), repository([])],
    [inventory([{ key, byteSize: 12, modifiedAt: old, regularFile: true }]), repository([], true)]
  ] as const) {
    const report = await new LocalMediaOrphanDryRun(store, repo).run({ now: new Date("2026-12-03T08:00:00Z") });
    assert.equal(report.status, "incomplete");
    assert.equal(report.findings[0]?.classification, "unclassified");
    assert.equal(report.deletionPerformed, false);
  }
});

test("reports missing volume as unavailable and does not infer orphan files", async () => {
  const report = await new LocalMediaOrphanDryRun(inventory([], false, false), repository([])).run();
  assert.equal(report.status, "storage_unavailable");
  assert.deepEqual(report.findings, []);
});

test("rejects unsafe limits and age thresholds", async () => {
  const service = new LocalMediaOrphanDryRun(inventory([]), repository([]));
  await assert.rejects(() => service.run({ limit: 1_001 }));
  await assert.rejects(() => service.run({ minimumAgeMs: 1_000 }));
});


test("skips database inventory when the local filesystem scan is unavailable or truncated", async () => {
  let databaseCalls = 0;
  const db = {
    listLocalVolumeObjectKeys: async () => {
      databaseCalls += 1;
      return { keys: [], truncated: false };
    }
  };
  const missing = await new LocalMediaOrphanDryRun(inventory([], false, false), db).run();
  assert.equal(missing.status, "storage_unavailable");
  assert.equal(databaseCalls, 0);

  const partial = await new LocalMediaOrphanDryRun(
    inventory([{ key, byteSize: 10, modifiedAt: old, regularFile: true }], true),
    db
  ).run({ now: new Date("2026-12-03T08:00:00Z") });
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.findings[0]?.classification, "unclassified");
  assert.equal(databaseCalls, 0);
});
