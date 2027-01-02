import { eq } from "drizzle-orm";
import type { EntityId } from "@affiliateos/shared";
import type { StoryPublicationConfirmation, StoryPublicationConfirmationRepository } from "../domain/story-publication-confirmation.js";
import { storyPublicationConfirmations } from "./schema.js";

type DatabaseExecutor = any;
const toConfirmation = (row: typeof storyPublicationConfirmations.$inferSelect): StoryPublicationConfirmation => ({
  contentId: row.contentId,
  confirmedAt: row.confirmedAt,
  source: "manual_operator",
  ...(row.externalStoryId ? { externalStoryId: row.externalStoryId } : {})
});
export class DrizzleStoryPublicationConfirmationRepository implements StoryPublicationConfirmationRepository {
  constructor(private readonly db: DatabaseExecutor) {}
  async findByContentId(contentId: EntityId) {
    const rows = await this.db.select().from(storyPublicationConfirmations)
      .where(eq(storyPublicationConfirmations.contentId, contentId)).limit(1);
    return rows[0] ? toConfirmation(rows[0]) : undefined;
  }
  async confirm(input: StoryPublicationConfirmation) {
    const rows = await this.db.insert(storyPublicationConfirmations).values({
      contentId: input.contentId,
      confirmedAt: input.confirmedAt,
      source: "manual_operator",
      externalStoryId: input.externalStoryId ?? null
    }).onConflictDoUpdate({
      target: storyPublicationConfirmations.contentId,
      // Keep the original confirmation timestamp on retries. When no external ID
      // is supplied, perform a harmless self-assignment instead of passing a
      // Drizzle column object as an update value.
      set: input.externalStoryId
        ? { externalStoryId: input.externalStoryId }
        : { contentId: input.contentId }
    }).returning();
    if (!rows[0]) throw new Error("Story publication confirmation could not be persisted.");
    return toConfirmation(rows[0]);
  }
}
