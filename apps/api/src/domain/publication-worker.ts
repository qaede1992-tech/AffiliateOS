import type { EntityId } from "@affiliateos/shared";
import { ContentService } from "./content.js";
import { PublisherExecutor } from "./publisher-executor.js";
import type { PublicationJob } from "./publication-job.js";
import { PublicationJobService } from "./publication-job-service.js";
import type { PublicationJobRepository } from "./publication-job.js";
import { PublicationOperationService } from "./publication-operation-service.js";
import type { PublicationDispatchReservationRepository } from "./publication-dispatch-reservation.js";
import { InMemoryPublicationOperationRepository, type PublicationOperationRepository } from "./publication-operation.js";

const ACCEPTED_RECONCILIATION_DELAY_MS = 2 * 60 * 1000;
const PROCESSING_RECONCILIATION_DELAY_MS = 2 * 60 * 1000;
const RECONCILIATION_BATCH_LIMIT = 100;
const PUBLICATION_JOB_BATCH_LIMIT = 100;
export const PUBLICATION_JOB_LOCK_TIMEOUT_MS = 10 * 60 * 1000;

const TERMINAL_PUBLICATION_ERROR_CODES = new Set([
  "PRODUCT_NOT_ACTIVE",
  "PRODUCT_NOT_FOUND",
  "CONTENT_NOT_FOUND",
  "SOCIAL_ACCOUNT_NOT_FOUND",
  "AFFILIATE_OFFER_NOT_AVAILABLE"
]);

const isTerminalPublicationError = (error: unknown): boolean => {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && TERMINAL_PUBLICATION_ERROR_CODES.has(code);
};

const reconciliationEligibleAt = (operation: import("./publication-operation.js").PublicationOperation): number => {
  const updatedAt = new Date(operation.updatedAt).getTime();
  if (!Number.isFinite(updatedAt)) return 0;
  const delay = operation.status === "accepted" ? ACCEPTED_RECONCILIATION_DELAY_MS : PROCESSING_RECONCILIATION_DELAY_MS;
  return updatedAt + delay;
};

import { publicationRetryDelayMs } from "./publication-job.js";
export { publicationRetryDelayMs } from "./publication-job.js";
export type PublicationWorkerResult = {
  jobId: EntityId;
  contentId: EntityId;
  status: "succeeded" | "failed" | "pending_approval" | "awaiting_confirmation" | "processing" | "skipped";
  externalPostId?: string;
  error?: string;
};

export class PublicationWorker {
  private readonly operations: PublicationOperationService;

  constructor(
    private readonly jobs: PublicationJobRepository,
    private readonly jobService: PublicationJobService,
    private readonly executor: PublisherExecutor,
    private readonly contentService?: ContentService,
    operationRepository?: PublicationOperationRepository,
    private readonly dispatchReservations?: PublicationDispatchReservationRepository
  ) {
    this.operations = new PublicationOperationService(operationRepository ?? new InMemoryPublicationOperationRepository());
  }

  async nextWakeAt(): Promise<Date | undefined> {
    if (!this.jobs.nextWakeAt) throw new Error("Publication job repository must implement bounded nextWakeAt().");
    const jobsWakeAt = await this.jobs.nextWakeAt(PUBLICATION_JOB_LOCK_TIMEOUT_MS);
    const earliestOperationUpdatedAt = await this.operations.findEarliestReconciliationUpdatedAt();
    const operationWakeAt = earliestOperationUpdatedAt
      ? new Date(new Date(earliestOperationUpdatedAt).getTime() + ACCEPTED_RECONCILIATION_DELAY_MS)
      : undefined;
    const candidates = [jobsWakeAt, operationWakeAt]
      .filter((candidate): candidate is Date => Boolean(candidate) && Number.isFinite(candidate!.getTime()));
    return candidates.length > 0
      ? new Date(Math.min(...candidates.map((candidate) => candidate.getTime())))
      : undefined;
  }

  async runOnce(now = new Date()): Promise<PublicationWorkerResult[]> {
    const results = await this.reconcile(now);
    if (!this.jobs.listClaimable) throw new Error("Publication job repository must implement bounded listClaimable().");
    const candidates = await this.jobs.listClaimable(now, PUBLICATION_JOB_LOCK_TIMEOUT_MS, PUBLICATION_JOB_BATCH_LIMIT);

    for (const candidate of candidates) {
      if (candidate.status === "failed" && await this.shouldSkipFailedJobRetry(candidate)) continue;
      const claimed = await this.jobService.claim(candidate.id, now);
      if (!claimed) continue;
      results.push(await this.process(claimed, now));
    }
    return results;
  }

  private async shouldSkipFailedJobRetry(job: PublicationJob): Promise<boolean> {
    if (job.status !== "failed" || !this.contentService) return false;
    try {
      const content = await this.contentService.get(job.contentId);
      // A durable Instagram reservation must be reconciled even when an earlier
      // worker attempt marked the job failed after the provider accepted or
      // published the post. Skipping on content.status === "published" here
      // would strand the reservation before process() can restore job success.
      if (content.platform === "instagram" && this.dispatchReservations) {
        const reservation = await this.dispatchReservations.findByJobProvider(job.id, "instagram-graph");
        if (reservation) return false;
      }
      // A failed job is retryable only while its content remains scheduled or
      // failed (the latter is reset to scheduled by prepareRetry). Draft or
      // already-published content without a dispatch reservation must not retry.
      return content.status !== "scheduled" && content.status !== "failed";
    } catch {
      // A missing content record cannot be published; avoid retrying it forever.
      return true;
    }
  }

  private async reconcile(now: Date): Promise<PublicationWorkerResult[]> {
    const results: PublicationWorkerResult[] = [];
    const updatedBefore = new Date(now.getTime() - ACCEPTED_RECONCILIATION_DELAY_MS);
    const operations = await this.operations.listReconciliationCandidates(updatedBefore, RECONCILIATION_BATCH_LIMIT);
    for (const operation of operations) {
      if (operation.status !== "accepted" && operation.status !== "processing") continue;
      if (reconciliationEligibleAt(operation) > now.getTime()) continue;
      try {
        const checked = await this.executor.check(operation);
        let effectiveResult = checked.result;
        if (this.dispatchReservations && operation.provider === "instagram-graph") {
          const reservation = await this.dispatchReservations.findByJobProvider(operation.jobId, operation.provider);
          if (reservation) {
            if (reservation.state === "published" && reservation.externalPostId) {
              // A previous worker may have persisted the reservation but crashed
              // before advancing the publication operation. The reservation is
              // the durable source of truth and must not be regressed by a stale
              // provider check.
              effectiveResult = { status: "published", externalPostId: reservation.externalPostId };
            } else if (reservation.state === "failed") {
              effectiveResult = { status: "failed", error: reservation.lastError ?? "Instagram dispatch was marked failed." };
            } else if (reservation.state === "accepted" || reservation.state === "needs_reconciliation") {
              if (checked.result.status === "published") {
                const resolvedAt = now.toISOString();
                const saved = await this.dispatchReservations.transition(reservation.id, [reservation.state], {
                  ...reservation, state: "published", externalPostId: checked.result.externalPostId,
                  resolvedAt, updatedAt: resolvedAt
                });
                if (!saved) {
                  results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "skipped" });
                  continue;
                }
              } else if (checked.result.status === "failed") {
                const resolvedAt = now.toISOString();
                const saved = await this.dispatchReservations.transition(reservation.id, [reservation.state], {
                  ...reservation, state: "failed", lastError: checked.result.error.slice(0, 1000),
                  resolvedAt, updatedAt: resolvedAt
                });
                if (!saved) {
                  results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "skipped" });
                  continue;
                }
              }
            } else {
              // A reservation in a dispatch-fenced or pre-dispatch state cannot
              // be resolved by an operation check that lacks matching durable
              // acceptance state. Keep the job pending for explicit recovery.
              results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "awaiting_confirmation" });
              continue;
            }
          }
        }
        const transitionTo = effectiveResult.status === "processing"
          ? { status: "processing" as const }
          : effectiveResult.status === "published"
            ? { status: "published" as const, externalPostId: effectiveResult.externalPostId }
            : { status: "failed" as const, error: effectiveResult.error };
        const transitioned = await this.operations.transition(operation.id, transitionTo.status, {
          externalPostId: transitionTo.status === "published" ? transitionTo.externalPostId : undefined,
          error: transitionTo.status === "failed" ? transitionTo.error : undefined
        }, now);

        if (!transitioned) {
          results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "skipped" });
          continue;
        }
        const effectiveStatus = transitioned.status;
        if (effectiveStatus === "published" && transitioned.externalPostId) {
          await this.contentService?.update(operation.contentId, { status: "published", publishedAt: now.toISOString() });
          await this.jobService.succeed(operation.jobId, transitioned.externalPostId, now);
          results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "succeeded", externalPostId: transitioned.externalPostId });
          continue;
        }
        if (effectiveStatus === "failed") {
          const error = transitioned.lastError ?? "Publication failed.";
          await this.contentService?.update(operation.contentId, { status: "failed" });
          await this.jobService.fail(operation.jobId, error, now);
          results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "failed", error });
          continue;
        }
        results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "processing" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("does not support publication status checks") || isTerminalPublicationError(error)) {
          const transitioned = await this.operations.transition(operation.id, "failed", { error: message }, now);
          if (transitioned.status !== "failed") {
            results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "skipped" });
            continue;
          }
          await this.contentService?.update(operation.contentId, { status: "failed" }).catch(() => undefined);
          await this.jobService.fail(operation.jobId, message, now, true);
          results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "failed", error: message });
          continue;
        }
        await this.operations.transition(operation.id, "processing", { error: message }, now);
        results.push({ jobId: operation.jobId, contentId: operation.contentId, status: "processing", error: message });
      }
    }
    return results;
  }

  private async process(job: PublicationJob, now: Date): Promise<PublicationWorkerResult> {
    try {
      await this.prepareRetry(job);
      const existingOperations = await this.operations.listByJobId(job.id);
      const publishedOperation = existingOperations.find((operation) => operation.status === "published" && operation.externalPostId);
      if (publishedOperation?.externalPostId) {
        await this.contentService?.update(job.contentId, { status: "published", publishedAt: now.toISOString() });
        await this.jobService.succeed(job.id, publishedOperation.externalPostId, now);
        return { jobId: job.id, contentId: job.contentId, status: "succeeded", externalPostId: publishedOperation.externalPostId };
      }
      const inFlightOperation = existingOperations.find((operation) => operation.status === "accepted" || operation.status === "processing");
      if (inFlightOperation) {
        await this.jobService.awaitConfirmation(job.id, now);
        return { jobId: job.id, contentId: job.contentId, status: "awaiting_confirmation" };
      }
      if (this.dispatchReservations && this.contentService) {
        const content = await this.contentService.get(job.contentId);
        if (content.platform === "instagram") {
          const reservation = await this.dispatchReservations.findByJobProvider(job.id, "instagram-graph");
          if (reservation) {
            // Recover the crash window after the provider returned a published
            // post but before the job/content success transaction completed.
            if (reservation.state === "published" && reservation.externalPostId) {
              await this.contentService.update(job.contentId, { status: "published", publishedAt: reservation.updatedAt });
              await this.jobService.succeed(job.id, reservation.externalPostId, now);
              return { jobId: job.id, contentId: job.contentId, status: "succeeded", externalPostId: reservation.externalPostId };
            }
            if (reservation.state === "failed") {
              const error = reservation.lastError ?? "Instagram dispatch was marked failed during reconciliation.";
              await this.contentService.update(job.contentId, { status: "failed" });
              await this.jobService.fail(job.id, error, now);
              return { jobId: job.id, contentId: job.contentId, status: "failed", error };
            }
            // A reservation left in "reserved" proves the provider request was
            // never claimed. Allow PublisherExecutor to verify the immutable
            // snapshot and atomically claim reserved -> dispatching. Every later
            // state remains a hard fence until reconciliation resolves it.
            if (reservation.state !== "reserved") {
              if (reservation.providerOperationId && reservation.state === "accepted") {
                await this.operations.create({
                  contentId: job.contentId,
                  jobId: job.id,
                  provider: reservation.provider,
                  providerOperationId: reservation.providerOperationId
                }, now);
              }
              await this.jobService.awaitConfirmation(job.id, now);
              return {
                jobId: job.id,
                contentId: job.contentId,
                status: "awaiting_confirmation",
                error: reservation.state === "uncertain" || reservation.state === "dispatching"
                  ? "Instagram dispatch outcome is uncertain; automatic redispatch is blocked."
                  : undefined
              };
            }
          }
        }
      }
      if (this.contentService) {
        const content = await this.contentService.get(job.contentId);
        if (content.platform === "tiktok" && (!job.confirmedAt || !job.tiktokApproval)) {
          await this.jobService.requestApproval(job.id, now);
          return { jobId: job.id, contentId: job.contentId, status: "pending_approval" };
        }
      }
      const result = await this.executor.execute(job.contentId, now, job.idempotencyKey, job.tiktokApproval, job.id);
      if (result.status === "published" && result.externalPostId) {
        await this.jobService.succeed(job.id, result.externalPostId, now);
        return { jobId: job.id, contentId: job.contentId, status: "succeeded", externalPostId: result.externalPostId };
      }

      if (result.status === "accepted" && result.providerOperationId) {
        const operation = await this.operations.create({
          contentId: job.contentId,
          jobId: job.id,
          provider: result.provider ?? result.content.platform,
          providerOperationId: result.providerOperationId
        }, now);
        if (operation.status === "published" && operation.externalPostId) {
          await this.contentService?.update(job.contentId, { status: "published", publishedAt: now.toISOString() });
          await this.jobService.succeed(job.id, operation.externalPostId, now);
          return { jobId: job.id, contentId: job.contentId, status: "succeeded", externalPostId: operation.externalPostId };
        }
        if (operation.status === "failed") {
          const error = operation.lastError ?? "Publication operation failed.";
          await this.contentService?.update(job.contentId, { status: "failed" });
          await this.jobService.fail(job.id, error, now);
          return { jobId: job.id, contentId: job.contentId, status: "failed", error };
        }
        await this.jobService.awaitConfirmation(job.id, now);
        return { jobId: job.id, contentId: job.contentId, status: "awaiting_confirmation" };
      }

      if (result.status === "unsupported") {
        const error = `No publisher adapter supports ${result.content.platform}.`;
        await this.jobService.fail(job.id, error, now);
        return { jobId: job.id, contentId: job.contentId, status: "failed", error };
      }

      const error = `Publication was not completed (status: ${result.status}).`;
      await this.jobService.fail(job.id, error, now);
      return { jobId: job.id, contentId: job.contentId, status: "failed", error };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const terminal = isTerminalPublicationError(error);
      if (terminal) {
        await this.contentService?.update(job.contentId, { status: "failed" }).catch(() => undefined);
      }
      await this.jobService.fail(job.id, error, now, terminal);
      return { jobId: job.id, contentId: job.contentId, status: "failed", error: message };
    }
  }

  private async prepareRetry(job: PublicationJob): Promise<void> {
    if (job.attemptCount <= 1 || !this.contentService) return;
    const content = await this.contentService.get(job.contentId);
    if (content.status !== "failed") return;
    await this.contentService.update(content.id, { status: "scheduled" });
  }
}

class InMemoryFallbackPublicationOperationRepository implements PublicationOperationRepository {
  private readonly operations = new Map<string, import("./publication-operation.js").PublicationOperation>();
  async list() { return [...this.operations.values()]; }
  async listByJobId(jobId: string) {
    return [...this.operations.values()]
      .filter((operation) => operation.jobId === jobId)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }
  async findById(id: string) { return this.operations.get(id); }
  async findByProviderOperation(provider: string, providerOperationId: string) { return [...this.operations.values()].find((operation) => operation.provider === provider && operation.providerOperationId === providerOperationId); }
  async save(operation: import("./publication-operation.js").PublicationOperation) { this.operations.set(operation.id, operation); return operation; }
  async saveIfAbsent(operation: import("./publication-operation.js").PublicationOperation) {
    const existing = await this.findByProviderOperation(operation.provider, operation.providerOperationId);
    if (existing) return existing;
    this.operations.set(operation.id, operation);
    return operation;
  }
}
