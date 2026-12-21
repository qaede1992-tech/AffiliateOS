import type { Content, EntityId } from "@affiliateos/shared";
import { DomainError } from "./errors.js";
import type { Repository } from "./repository.js";

export interface StoryPublicationConfirmation {
  contentId: EntityId;
  confirmedAt: string;
  source: "manual_operator";
  externalStoryId?: string;
}
export interface StoryPublicationConfirmationRepository {
  findByContentId(contentId: EntityId): Promise<StoryPublicationConfirmation | undefined>;
  confirm(input: StoryPublicationConfirmation): Promise<StoryPublicationConfirmation>;
}
export class InMemoryStoryPublicationConfirmationRepository implements StoryPublicationConfirmationRepository {
  private readonly rows = new Map<EntityId, StoryPublicationConfirmation>();
  async findByContentId(contentId: EntityId) { return this.rows.get(contentId); }
  async confirm(input: StoryPublicationConfirmation) {
    const current = this.rows.get(input.contentId);
    const next = current
      ? { ...current, ...(input.externalStoryId ? { externalStoryId: input.externalStoryId } : {}) }
      : input;
    this.rows.set(input.contentId, next);
    return next;
  }
}
export interface StoryPublicationConfirmationResult {
  status: "user_confirmed";
  verification: "not_verified_by_instagram";
  confirmation: StoryPublicationConfirmation;
}
export class StoryPublicationConfirmationService {
  constructor(
    private readonly contents: Repository<Content>,
    private readonly confirmations: StoryPublicationConfirmationRepository
  ) {}
  async get(contentId: EntityId): Promise<StoryPublicationConfirmationResult | null> {
    const content = await this.requireStory(contentId);
    void content;
    const confirmation = await this.confirmations.findByContentId(contentId);
    return confirmation ? { status: "user_confirmed", verification: "not_verified_by_instagram", confirmation } : null;
  }
  async confirm(contentId: EntityId, externalStoryId?: string): Promise<StoryPublicationConfirmationResult> {
    await this.requireStory(contentId);
    const confirmation = await this.confirmations.confirm({
      contentId,
      confirmedAt: new Date().toISOString(),
      source: "manual_operator",
      ...(externalStoryId ? { externalStoryId } : {})
    });
    return { status: "user_confirmed", verification: "not_verified_by_instagram", confirmation };
  }
  private async requireStory(contentId: EntityId): Promise<Content> {
    const content = await this.contents.findById(contentId);
    if (!content) throw new DomainError("CONTENT_NOT_FOUND", "The content does not exist.", 404);
    if (content.platform !== "instagram" || content.contentType !== "story") {
      throw new DomainError("INSTAGRAM_STORY_REQUIRED", "Manual publication confirmation is only available for Instagram Story content.", 409);
    }
    return content;
  }
}
