import test from "node:test";
import assert from "node:assert/strict";
import type { Content } from "@affiliateos/shared";
import { InMemoryRepository } from "../src/domain/repository.js";
import {
  InMemoryStoryPublicationConfirmationRepository,
  StoryPublicationConfirmationService
} from "../src/domain/story-publication-confirmation.js";

const makeContent = (overrides: Partial<Content> = {}): Content => ({
  id: "00000000-0000-4000-8000-000000000101",
  platform: "instagram",
  contentType: "story",
  status: "draft",
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  ...overrides
});

test("manual Story confirmation persists without changing content publication state", async () => {
  const contents = new InMemoryRepository<Content>();
  const confirmations = new InMemoryStoryPublicationConfirmationRepository();
  const content = makeContent();
  await contents.save(content);
  const service = new StoryPublicationConfirmationService(contents, confirmations);

  const result = await service.confirm(content.id, "story-external-123");
  assert.equal(result.status, "user_confirmed");
  assert.equal(result.verification, "not_verified_by_instagram");
  assert.equal(result.confirmation.source, "manual_operator");
  assert.equal(result.confirmation.externalStoryId, "story-external-123");
  assert.equal((await contents.findById(content.id))?.status, "draft");
  assert.equal((await contents.findById(content.id))?.publishedAt, undefined);
});

test("manual Story confirmation is idempotent and can add an external Story ID", async () => {
  const contents = new InMemoryRepository<Content>();
  const confirmations = new InMemoryStoryPublicationConfirmationRepository();
  const content = makeContent();
  await contents.save(content);
  const service = new StoryPublicationConfirmationService(contents, confirmations);

  const first = await service.confirm(content.id);
  const second = await service.confirm(content.id, "story-external-456");
  assert.equal(first.confirmation.confirmedAt, second.confirmation.confirmedAt);
  assert.equal(second.confirmation.externalStoryId, "story-external-456");
  assert.equal((await confirmations.findByContentId(content.id))?.source, "manual_operator");
});

test("manual confirmation rejects non-Instagram-Story content", async () => {
  const contents = new InMemoryRepository<Content>();
  const confirmations = new InMemoryStoryPublicationConfirmationRepository();
  const content = makeContent({ platform: "tiktok" });
  await contents.save(content);
  const service = new StoryPublicationConfirmationService(contents, confirmations);

  await assert.rejects(() => service.confirm(content.id), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "INSTAGRAM_STORY_REQUIRED");
    return true;
  });
});

test("manual confirmation returns content not found for an unknown ID", async () => {
  const service = new StoryPublicationConfirmationService(
    new InMemoryRepository<Content>(),
    new InMemoryStoryPublicationConfirmationRepository()
  );
  await assert.rejects(() => service.confirm("00000000-0000-4000-8000-000000000199"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CONTENT_NOT_FOUND");
    return true;
  });
});
