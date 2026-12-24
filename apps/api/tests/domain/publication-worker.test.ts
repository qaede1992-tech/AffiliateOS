import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { InMemoryPublicationDispatchReservationRepository } from "../../src/domain/publication-dispatch-reservation.js";
import assert from "node:assert/strict";
import type { Content, Product, SocialAccount } from "@affiliateos/shared";
import { ContentService } from "../../src/domain/content.js";
import { PublisherExecutor } from "../../src/domain/publisher-executor.js";
import { PublicationJobService } from "../../src/domain/publication-job-service.js";
import { InMemoryPublicationJobRepository, MAX_PUBLICATION_JOB_ATTEMPTS } from "../../src/domain/publication-job.js";
import { PublicationWorker, publicationRetryDelayMs } from "../../src/domain/publication-worker.js";
import { DomainError } from "../../src/domain/errors.js";
import type { SocialPublisher } from "../../src/domain/distribution-engine.js";
import { InMemoryProductCatalogRepository, InMemoryRepository, InMemorySocialAccountRepository } from "../../src/domain/repository.js";
import { InMemoryPublicationOperationRepository } from "../../src/domain/publication-operation.js";

const product: Product = {
  id: "product-1", marketplaceId: "marketplace-1", externalProductId: "external-1", name: "Demo Product",
  priceCents: 10000, currency: "USD", reviewCount: 10, soldCount: 50, productUrl: "https://example.com/product", status: "active",
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};

const account: SocialAccount = {
  id: "tiktok-account", platform: "tiktok", accountReference: "tiktok-ref", status: "active", connection: {},
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};

const setup = async (scheduledAt = "2026-09-20T10:00:00.000Z") => {
  const contents = new InMemoryRepository<Content>();
  const campaigns = new InMemoryRepository<any>();
  const products = new InMemoryProductCatalogRepository();
  await products.save(product);
  const contentService = new ContentService(contents, campaigns, products);
  const socialAccounts = new InMemorySocialAccountRepository();
  await socialAccounts.save(account);
  const jobs = new InMemoryPublicationJobRepository();
  const jobService = new PublicationJobService(jobs);
  const content = await contentService.create({ productId: product.id, platform: "tiktok", contentType: "affiliate-promotion", status: "scheduled", scheduledAt });
  return { contentService, socialAccounts, jobs, jobService, content };
};

const workerFor = (contentService: ContentService, socialAccounts: InMemorySocialAccountRepository, jobs: InMemoryPublicationJobRepository, jobService: PublicationJobService, publishers: SocialPublisher[] = [], operationRepository?: import("../../src/domain/publication-operation.js").PublicationOperationRepository, dispatchReservations?: InMemoryPublicationDispatchReservationRepository) =>
  new PublicationWorker(jobs, jobService, new PublisherExecutor(contentService, socialAccounts, publishers, undefined, undefined, undefined, undefined, undefined, undefined, dispatchReservations), contentService, operationRepository, dispatchReservations);

const approval = {
  privacyLevel: "SELF_ONLY",
  disableComment: false,
  disableDuet: false,
  disableStitch: false,
  commercialDisclosureEnabled: false,
  brandOrganicToggle: false,
  brandContentToggle: false,
  musicUsageConfirmed: true,
  previewConfirmed: true
} as const;

const enqueueApproved = async (jobService: PublicationJobService, jobs: InMemoryPublicationJobRepository, content: Content) => {
  const job = await jobService.enqueue(content);
  await jobs.save({ ...job, status: "pending_approval" });
  await jobService.confirmWithApproval(job.id, approval, new Date("2026-09-20T10:30:00.000Z"));
  return (await jobService.require(job.id));
};


describe("PublicationWorker", () => {
  it("blocks TikTok publication until explicit approval", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    let publishes = 0;
    const publisher: SocialPublisher = {
      provider: "tiktok",
      supports: (platform) => platform === "tiktok",
      publish: async () => { publishes += 1; return { externalPostId: "must-not-publish", status: "published" }; }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher]);
    const job = await jobService.enqueue(content);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.deepEqual(results[0], { jobId: job.id, contentId: content.id, status: "pending_approval" });
    assert.equal((await jobs.findById(job.id))?.status, "pending_approval");
    assert.equal(publishes, 0);
    await jobService.confirmWithApproval(job.id, approval, new Date("2026-09-20T11:01:00.000Z"));
    const approved = await worker.runOnce(new Date("2026-09-20T11:02:00.000Z"));
    assert.equal(approved[0]?.status, "succeeded");
    assert.equal(publishes, 1);
  });

  it("claims and completes a due publication job", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    let publishes = 0;
    const publisher: SocialPublisher = {
      provider: "tiktok",
      supports: (platform) => platform === "tiktok",
      publish: async () => { publishes += 1; return { externalPostId: "external-post-1", status: "published" }; }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher]);
    const job = await enqueueApproved(jobService, jobs, content);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    const stored = await jobs.findById(job.id);
    assert.deepEqual(results[0], { jobId: job.id, contentId: content.id, status: "succeeded", externalPostId: "external-post-1" });
    assert.equal(stored?.status, "succeeded");
    assert.equal(stored?.attemptCount, 1);
    assert.equal(publishes, 1);
  });

  it("uses the content-bound social account when multiple accounts share a platform", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    const bound = { ...account, id: "bound-account", accountReference: "bound-ref" };
    const fallback = { ...account, id: "other-account", accountReference: "other-ref" };
    await socialAccounts.save(bound);
    await socialAccounts.save(fallback);
    const content = await contentService.create({ productId: product.id, platform: "tiktok", contentType: "affiliate-promotion", status: "scheduled", scheduledAt: "2026-09-20T10:00:00.000Z", socialAccountId: bound.id });
    let selectedAccount: string | undefined;
    const publisher: SocialPublisher = {
      provider: "tiktok",
      supports: () => true,
      publish: async ({ account: selected }) => {
        selectedAccount = selected.id;
        return { externalPostId: "bound-post", status: "published" };
      }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher]);
    const job = await enqueueApproved(jobService, jobs, content);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.equal(results[0]?.status, "succeeded");
    assert.equal(selectedAccount, bound.id);
  });

  it("uses bounded publication job candidates when the repository provides them", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    let candidateReads = 0;
    const boundedJobs = {
      ...jobs,
      list: async () => { throw new Error("unbounded job listing should not be used"); },
      listClaimable: async () => {
        candidateReads += 1;
        return [];
      }
    } as import("../../src/domain/publication-job.js").PublicationJobRepository;
    const worker = workerFor(contentService, socialAccounts, boundedJobs, jobService);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.deepEqual(results, []);
    assert.equal(candidateReads, 1);
  });

  it("uses bounded reconciliation candidates when the repository provides them", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    const operations = new InMemoryPublicationOperationRepository();
    let candidateReads = 0;
    const boundedRepository = {
      ...operations,
      list: async () => { throw new Error("unbounded operation listing should not be used"); },
      listReconciliationCandidates: async () => {
        candidateReads += 1;
        return [];
      }
    } as import("../../src/domain/publication-operation.js").PublicationOperationRepository;
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [], boundedRepository);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.deepEqual(results, []);
    assert.equal(candidateReads, 1);
  });

  it("fails closed when an accepted operation cannot be reconciled", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const publisher: SocialPublisher = {
      provider: "no-check-provider",
      supports: () => true,
      publish: async () => ({ status: "accepted", providerOperationId: "operation-no-check" })
    };
    const operations = new InMemoryPublicationOperationRepository();
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const job = await enqueueApproved(jobService, jobs, content);
    const accepted = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.equal(accepted[0]?.status, "awaiting_confirmation");
    const recovered = await worker.runOnce(new Date("2026-09-20T11:03:00.000Z"));
    assert.equal(recovered[0]?.status, "failed");
    assert.match(recovered[0]?.error ?? "", /does not support publication status checks/);
    assert.equal((await jobs.findById(job.id))?.status, "failed");
    assert.equal((await operations.findByProviderOperation("no-check-provider", "operation-no-check"))?.status, "failed");
    assert.equal((await contentService.get(content.id)).status, "failed");
  });

  it("waits for an accepted provider operation before publishing content", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    let checks = 0;
    const publisher: SocialPublisher = {
      provider: "test-provider",
      supports: () => true,
      publish: async () => ({ status: "accepted", providerOperationId: "operation-1" }),
      checkPublication: async () => {
        checks += 1;
        return checks === 1 ? { status: "processing" } : { status: "published", externalPostId: "external-post-async" };
      }
    };
    const operations = new InMemoryPublicationOperationRepository();
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const job = await enqueueApproved(jobService, jobs, content);
    const testNow = new Date("2026-09-20T11:00:00.000Z");
    const first = await worker.runOnce(testNow);
    assert.equal(first.at(-1)?.status, "awaiting_confirmation");
    assert.equal((await jobs.findById(job.id))?.status, "awaiting_confirmation");
    assert.equal((await contentService.get(content.id)).status, "scheduled");
    const blocked = await worker.runOnce(new Date(testNow.getTime() + 60_000));
    assert.deepEqual(blocked, []);
    assert.equal(checks, 0);
    const second = await worker.runOnce(new Date(testNow.getTime() + 30 * 60_000));
    assert.equal(second[0]?.status, "processing");
    const third = await worker.runOnce(new Date(testNow.getTime() + 150 * 60_000));
    assert.deepEqual(third[0], { jobId: job.id, contentId: content.id, status: "succeeded", externalPostId: "external-post-async" });
    assert.equal((await jobs.findById(job.id))?.status, "succeeded");
    assert.equal((await contentService.get(content.id)).status, "published");
  });


  it("does not submit a second publication when retrying a job with an accepted operation", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const instagramAccount = {
      ...account,
      id: "instagram-account",
      platform: "instagram" as const,
      accountReference: "instagram-ref"
    };
    await socialAccounts.save(instagramAccount);
    const instagramContent = await contentService.update(content.id, {
      platform: "instagram",
      socialAccountId: instagramAccount.id
    });
    const job = await jobService.enqueue(instagramContent);
    await jobs.save({
      ...job,
      status: "failed",
      attemptCount: 1,
      updatedAt: "2026-09-20T11:58:00.000Z"
    });
    const operations = new InMemoryPublicationOperationRepository();
    await operations.save({
      id: "accepted-before-retry",
      contentId: instagramContent.id,
      jobId: job.id,
      provider: "instagram-graph",
      providerOperationId: "existing-container",
      status: "accepted",
      createdAt: "2026-09-20T11:59:30.000Z",
      updatedAt: "2026-09-20T11:59:30.000Z"
    });
    let publishCalls = 0;
    const publisher: SocialPublisher = {
      provider: "instagram-graph",
      supports: (platform) => platform === "instagram",
      publish: async () => {
        publishCalls += 1;
        return { status: "accepted", providerOperationId: "duplicate-container" };
      }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const results = await worker.runOnce(new Date("2026-09-20T12:00:00.000Z"));
    assert.equal(results[0]?.status, "awaiting_confirmation");
    assert.equal((await jobs.findById(job.id))?.status, "awaiting_confirmation");
    assert.equal(publishCalls, 0);
    assert.equal((await operations.listByJobId(job.id)).length, 1);
  });

  it("reconciles an accepted operation after the worker instance is recreated", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const operations = new InMemoryPublicationOperationRepository();
    let checks = 0;
    const publisher: SocialPublisher = {
      provider: "restart-safe-provider",
      supports: () => true,
      publish: async () => ({ status: "accepted", providerOperationId: "restart-safe-operation" }),
      checkPublication: async () => { checks += 1; return { status: "published", externalPostId: "restart-safe-post" }; }
    };
    const firstWorker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const job = await enqueueApproved(jobService, jobs, content);
    const accepted = await firstWorker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.equal(accepted[0]?.status, "awaiting_confirmation");
    assert.equal((await operations.list()).length, 1);
    const restartedWorker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const recovered = await restartedWorker.runOnce(new Date("2026-09-20T11:30:00.000Z"));
    assert.deepEqual(recovered[0], { jobId: job.id, contentId: content.id, status: "succeeded", externalPostId: "restart-safe-post" });
    assert.equal(checks, 1);
    assert.equal((await jobs.findById(job.id))?.status, "succeeded");
    assert.equal((await contentService.get(content.id)).status, "published");
    assert.equal((await operations.findByProviderOperation("restart-safe-provider", "restart-safe-operation"))?.status, "published");
  });

  it("resolves an accepted Instagram dispatch reservation before completing a published operation", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const instagramAccount = { ...account, id: "instagram-reconcile-account", platform: "instagram" as const };
    await socialAccounts.save(instagramAccount);
    const instagramContent = await contentService.update(content.id, {
      platform: "instagram", socialAccountId: instagramAccount.id
    });
    const job = await jobService.enqueue(instagramContent);
    await jobService.claim(job.id, new Date("2026-09-20T11:00:00.000Z"));
    await jobService.awaitConfirmation(job.id, new Date("2026-09-20T11:00:00.000Z"));
    const reservations = new InMemoryPublicationDispatchReservationRepository();
    await reservations.reserve({
      id: "instagram-reservation-reconcile",
      jobId: job.id,
      contentId: instagramContent.id,
      provider: "instagram-graph",
      state: "accepted",
      idempotencyKey: job.idempotencyKey,
      snapshot: { contentId: instagramContent.id },
      snapshotHash: createHash("sha256").update(instagramContent.id).digest("hex"),
      providerOperationId: "meta-container-reconcile",
      createdAt: "2026-09-20T10:00:00.000Z",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });
    const operations = new InMemoryPublicationOperationRepository();
    const operation = await operations.save({
      id: "instagram-operation-reconcile",
      contentId: instagramContent.id,
      jobId: job.id,
      provider: "instagram-graph",
      providerOperationId: "meta-container-reconcile",
      status: "accepted",
      createdAt: "2026-09-20T10:00:00.000Z",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });
    const publisher: SocialPublisher = {
      provider: "instagram-graph",
      supports: (platform) => platform === "instagram",
      publish: async () => { throw new Error("reconciliation must not dispatch a new post"); },
      checkPublication: async () => ({ status: "published", externalPostId: "instagram-post-reconciled" })
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations, reservations);
    const results = await worker.runOnce(new Date("2026-09-20T11:30:00.000Z"));
    assert.equal(results[0]?.status, "succeeded");
    assert.equal((await reservations.findByJobProvider(job.id, "instagram-graph"))?.state, "published");
    assert.equal((await reservations.findByJobProvider(job.id, "instagram-graph"))?.externalPostId, "instagram-post-reconciled");
    assert.equal((await operations.findById(operation.id))?.status, "published");
    assert.equal((await jobs.findById(job.id))?.status, "succeeded");
  });

  it("marks an accepted Instagram dispatch reservation failed when provider reconciliation proves failure", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const instagramAccount = { ...account, id: "instagram-failed-account", platform: "instagram" as const };
    await socialAccounts.save(instagramAccount);
    const instagramContent = await contentService.update(content.id, {
      platform: "instagram", socialAccountId: instagramAccount.id
    });
    const job = await jobService.enqueue(instagramContent);
    await jobService.claim(job.id, new Date("2026-09-20T11:00:00.000Z"));
    await jobService.awaitConfirmation(job.id, new Date("2026-09-20T11:00:00.000Z"));
    const reservations = new InMemoryPublicationDispatchReservationRepository();
    await reservations.reserve({
      id: "instagram-reservation-failed",
      jobId: job.id,
      contentId: instagramContent.id,
      provider: "instagram-graph",
      state: "accepted",
      idempotencyKey: job.idempotencyKey,
      snapshot: { contentId: instagramContent.id },
      snapshotHash: createHash("sha256").update(instagramContent.id).digest("hex"),
      providerOperationId: "meta-container-failed",
      createdAt: "2026-09-20T10:00:00.000Z",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });
    const operations = new InMemoryPublicationOperationRepository();
    const operation = await operations.save({
      id: "instagram-operation-failed",
      contentId: instagramContent.id,
      jobId: job.id,
      provider: "instagram-graph",
      providerOperationId: "meta-container-failed",
      status: "accepted",
      createdAt: "2026-09-20T10:00:00.000Z",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });
    const publisher: SocialPublisher = {
      provider: "instagram-graph",
      supports: (platform) => platform === "instagram",
      publish: async () => { throw new Error("reconciliation must not dispatch a new post"); },
      checkPublication: async () => ({ status: "failed", error: "Meta rejected the container." })
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations, reservations);
    const results = await worker.runOnce(new Date("2026-09-20T11:30:00.000Z"));
    assert.equal(results[0]?.status, "failed");
    assert.equal((await reservations.findByJobProvider(job.id, "instagram-graph"))?.state, "failed");
    assert.match((await reservations.findByJobProvider(job.id, "instagram-graph"))?.lastError ?? "", /Meta rejected/);
    assert.equal((await operations.findById(operation.id))?.status, "failed");
    assert.equal((await jobs.findById(job.id))?.status, "failed");
  });

  it("does not regress a published operation when concurrent reconciliation has a stale failed check", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const operations = new InMemoryPublicationOperationRepository();
    const job = await enqueueApproved(jobService, jobs, content);
    await jobService.claim(job.id, new Date("2026-09-20T11:00:00.000Z"));
    await jobService.awaitConfirmation(job.id, new Date("2026-09-20T11:00:00.000Z"));
    const operation = await operations.save({
      id: "race-operation",
      contentId: content.id,
      jobId: job.id,
      provider: "race-provider",
      providerOperationId: "race-provider-operation",
      status: "accepted",
      createdAt: "2026-09-20T10:00:00.000Z",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });

    let checks = 0;
    let releaseChecks!: () => void;
    const checksReady = new Promise<void>((resolve) => { releaseChecks = resolve; });
    const publisher: SocialPublisher = {
      provider: "race-provider",
      supports: () => true,
      publish: async () => ({ status: "accepted", providerOperationId: operation.providerOperationId }),
      checkPublication: async () => {
        const checkNumber = ++checks;
        if (checkNumber === 2) releaseChecks();
        await checksReady;
        return checkNumber === 2
          ? { status: "failed", error: "stale provider failure" }
          : { status: "published", externalPostId: "race-post" };
      }
    };

    const workerA = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const workerB = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], operations);
    const [resultA, resultB] = await Promise.all([
      workerA.runOnce(new Date("2026-09-20T11:03:00.000Z")),
      workerB.runOnce(new Date("2026-09-20T11:03:00.000Z"))
    ]);

    assert.equal(checks, 2);
    assert.ok([...resultA, ...resultB].some((result) => result.status === "succeeded"));
    assert.equal((await operations.findById(operation.id))?.status, "published");
    assert.equal((await jobs.findById(job.id))?.status, "succeeded");
    assert.equal((await contentService.get(content.id)).status, "published");
  });

  it("does not retry failed jobs after content is moved back to draft", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    const instagramContent = await contentService.create({
      productId: product.id,
      platform: "instagram",
      contentType: "affiliate-promotion",
      status: "scheduled",
      scheduledAt: "2026-09-20T10:00:00.000Z"
    });
    const job = await jobService.enqueue(instagramContent);
    await contentService.update(instagramContent.id, { status: "draft" });

    const worker = workerFor(contentService, socialAccounts, jobs, jobService);
    const first = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.equal(first[0]?.status, "failed");
    assert.match(first[0]?.error ?? "", /Only scheduled content can be published/);
    assert.equal((await jobs.findById(job.id))?.attemptCount, 1);

    const retry = await worker.runOnce(new Date("2026-09-20T13:00:00.000Z"));
    assert.deepEqual(retry, []);
    assert.equal((await jobs.findById(job.id))?.attemptCount, 1);
  });

  it("stops retrying failed publication jobs after the configured attempt limit", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    const job = await jobService.enqueue(content);
    await jobs.save({
      ...job,
      status: "failed",
      attemptCount: MAX_PUBLICATION_JOB_ATTEMPTS,
      lastError: "repeated provider failure",
      updatedAt: "2026-09-20T10:00:00.000Z"
    });
    const worker = workerFor(contentService, socialAccounts, jobs, jobService);
    const results = await worker.runOnce(new Date("2026-09-20T13:00:00.000Z"));
    assert.deepEqual(results, []);
    assert.equal((await jobs.findById(job.id))?.attemptCount, MAX_PUBLICATION_JOB_ATTEMPTS);
  });

  it("does not retry Instagram publication after a terminal affiliate eligibility failure", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    const instagramAccount: SocialAccount = {
      id: "instagram-terminal-account", platform: "instagram", accountReference: "instagram-terminal-ref", status: "active", connection: {},
      createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
    };
    await socialAccounts.save(instagramAccount);
    const instagramContent = await contentService.create({
      productId: product.id,
      platform: "instagram",
      contentType: "affiliate-promotion",
      status: "scheduled",
      scheduledAt: "2026-09-20T10:00:00.000Z",
      socialAccountId: instagramAccount.id
    });
    const job = await jobService.enqueue(instagramContent);
    let publishes = 0;
    const publisher: SocialPublisher = {
      provider: "instagram-graph",
      supports: (platform) => platform === "instagram",
      publish: async () => {
        publishes += 1;
        throw new DomainError("AFFILIATE_OFFER_NOT_AVAILABLE", "The selected affiliate offer is out of stock.");
      }
    };
    const dispatchReservations = new InMemoryPublicationDispatchReservationRepository();
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], undefined, dispatchReservations);
    const now = new Date("2026-09-20T11:00:00.000Z");

    const first = await worker.runOnce(now);
    const stored = await jobs.findById(job.id);
    assert.equal(first[0]?.status, "failed");
    assert.equal(stored?.status, "failed");
    assert.equal(stored?.attemptCount, MAX_PUBLICATION_JOB_ATTEMPTS);
    assert.equal((await contentService.get(instagramContent.id)).status, "failed");

    const retry = await worker.runOnce(new Date(now.getTime() + 60 * 60 * 1000));
    assert.deepEqual(retry, []);
    assert.equal((await jobs.findById(job.id))?.attemptCount, MAX_PUBLICATION_JOB_ATTEMPTS);
    assert.equal(publishes, 1, "terminal eligibility failures must not trigger repeated provider attempts");
  });

  it("records adapter failures and restores failed content before retrying after backoff", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    let attempts = 0;
    const publisher: SocialPublisher = {
      provider: "tiktok",
      supports: () => true,
      publish: async () => { attempts += 1; if (attempts === 1) throw new Error("temporary provider failure"); return { externalPostId: "external-post-2", status: "published" }; }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher]);
    const job = await enqueueApproved(jobService, jobs, content);
    const testNow = new Date("2026-09-20T11:00:00.000Z");
    const first = await worker.runOnce(testNow);
    assert.equal((await contentService.get(content.id)).status, "failed");
    const blocked = await worker.runOnce(new Date(testNow.getTime() + 59_999));
    const approvalResult = await worker.runOnce(new Date(testNow.getTime() + 60_000));
    await jobService.confirmWithApproval(job.id, approval, new Date(testNow.getTime() + 60_000));
    const retry = await worker.runOnce(new Date(testNow.getTime() + 60_001));
    const stored = await jobs.findById(job.id);
    assert.equal(first[0]?.status, "failed");
    assert.equal(first[0]?.error, "temporary provider failure");
    assert.deepEqual(blocked, []);
    assert.equal(approvalResult[0]?.status, "pending_approval");
    assert.equal(retry[0]?.status, "succeeded");
    assert.equal((await contentService.get(content.id)).status, "published");
    assert.equal(stored?.attemptCount, 3);
    assert.equal(stored?.status, "succeeded");
  });

  it("uses exponential retry delays capped at one hour", () => {
    assert.equal(publicationRetryDelayMs(0), 0);
    assert.equal(publicationRetryDelayMs(1), 60_000);
    assert.equal(publicationRetryDelayMs(2), 120_000);
    assert.equal(publicationRetryDelayMs(3), 240_000);
    assert.equal(publicationRetryDelayMs(20), 3_600_000);
  });

  it("recovers a stale processing job", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup();
    let publishes = 0;
    const publisher: SocialPublisher = {
      provider: "tiktok",
      supports: () => true,
      publish: async () => { publishes += 1; return { externalPostId: "external-post-recovered", status: "published" }; }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher]);
    const job = await enqueueApproved(jobService, jobs, content);
    await jobs.save({ ...job, status: "processing", attemptCount: 1, confirmedAt: "2026-09-20T10:30:00.000Z", lockedAt: "2026-09-20T10:40:00.000Z", updatedAt: "2026-09-20T10:40:00.000Z" });
    const results = await worker.runOnce(new Date("2026-09-20T10:50:00.000Z"));
    const stored = await jobs.findById(job.id);
    assert.equal(results[0]?.status, "succeeded");
    assert.equal(stored?.attemptCount, 2);
    assert.equal(publishes, 1);
  });

  it("leaves future jobs untouched", async () => {
    const { contentService, socialAccounts, jobs, jobService, content } = await setup("2026-09-20T12:00:00.000Z");
    const worker = workerFor(contentService, socialAccounts, jobs, jobService);
    const job = await enqueueApproved(jobService, jobs, content);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    const stored = await jobs.findById(job.id);
    assert.deepEqual(results, []);
    assert.equal(stored?.status, "pending");
    assert.equal(stored?.attemptCount, 0);
  });

  it("recovers an unclaimed Instagram reservation after a crash without redispatching ambiguous states", async () => {
    const { contentService, socialAccounts, jobs, jobService } = await setup();
    const instagramAccount: SocialAccount = {
      id: "instagram-account", platform: "instagram", accountReference: "instagram-ref", status: "active", connection: {},
      createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
    };
    await socialAccounts.save(instagramAccount);
    const content = await contentService.create({
      productId: product.id, platform: "instagram", contentType: "affiliate-promotion",
      status: "scheduled", scheduledAt: "2026-09-20T10:00:00.000Z", socialAccountId: instagramAccount.id
    });
    const job = await jobService.enqueue(content);
    const snapshot = {
      content: {
        id: content.id, platform: content.platform, contentType: content.contentType,
        title: content.title ?? null, caption: content.caption ?? null, script: content.script ?? null,
        cta: content.cta ?? null, mediaAssetIds: content.mediaAssetIds ?? [],
        productId: content.productId ?? null, socialAccountId: content.socialAccountId ?? null
      },
      account: { id: instagramAccount.id, platform: instagramAccount.platform, accountReference: instagramAccount.accountReference },
      mediaAssetIds: []
    };
    const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const reservations = new InMemoryPublicationDispatchReservationRepository();
    await reservations.reserve({
      id: "crash-window-reservation", jobId: job.id, contentId: content.id, provider: "instagram-graph",
      state: "reserved", idempotencyKey: job.idempotencyKey, snapshot, snapshotHash,
      createdAt: "2026-09-20T10:00:00.000Z", updatedAt: "2026-09-20T10:00:00.000Z"
    });
    let publishes = 0;
    const publisher: SocialPublisher = {
      provider: "instagram-graph",
      supports: (platform) => platform === "instagram",
      publish: async () => { publishes += 1; return { status: "published", externalPostId: "instagram-post-recovered" }; }
    };
    const worker = workerFor(contentService, socialAccounts, jobs, jobService, [publisher], undefined, reservations);
    const results = await worker.runOnce(new Date("2026-09-20T11:00:00.000Z"));
    assert.equal(results[0]?.status, "succeeded");
    assert.equal(publishes, 1);
    assert.equal((await reservations.findByJobProvider(job.id, "instagram-graph"))?.state, "published");
    assert.equal((await jobs.findById(job.id))?.status, "succeeded");
  });

});