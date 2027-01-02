import assert from "node:assert/strict";
import test from "node:test";
import { isInstagramStoryAspectRatio } from "../src/domain/content-story.js";

test("Instagram Story media readiness accepts exact and near-9:16 dimensions", () => {
  assert.equal(isInstagramStoryAspectRatio(1080, 1920), true);
  assert.equal(isInstagramStoryAspectRatio(720, 1280), true);
  assert.equal(isInstagramStoryAspectRatio(1080, 1900), true);
});

test("Instagram Story media readiness rejects landscape, square, and non-9:16 dimensions", () => {
  assert.equal(isInstagramStoryAspectRatio(1920, 1080), false);
  assert.equal(isInstagramStoryAspectRatio(1080, 1080), false);
  assert.equal(isInstagramStoryAspectRatio(1080, 1600), false);
});

test("Instagram Story media readiness rejects missing, non-finite, and invalid dimensions", () => {
  assert.equal(isInstagramStoryAspectRatio(undefined, 1920), false);
  assert.equal(isInstagramStoryAspectRatio(1080, undefined), false);
  assert.equal(isInstagramStoryAspectRatio(Number.NaN, 1920), false);
  assert.equal(isInstagramStoryAspectRatio(Number.POSITIVE_INFINITY, 1920), false);
  assert.equal(isInstagramStoryAspectRatio(0, 1920), false);
  assert.equal(isInstagramStoryAspectRatio(-1080, -1920), false);
});
