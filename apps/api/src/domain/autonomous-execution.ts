import { randomUUID } from "node:crypto";
import type { AffiliateOffer, AudienceSegment, ContentPlatform, Product } from "@affiliateos/shared";
import { AutonomousOpportunitySelector, isExecutableAffiliateOffer, type OpportunityCandidateSource, type OpportunitySelectionPolicy, type OpportunitySelectionPoliciesByMarketplace, type OpportunitySelectionAudit } from "./autonomous-opportunity.js";
import type { AutonomousFeedbackProvider } from "./autonomous-feedback.js";
import type { CampaignOrchestrator, CampaignOrchestrationResult } from "./campaign-orchestrator.js";
import { scoreOpportunity, type ScoredOpportunity } from "./opportunity-scoring.js";
import type { AutonomousRunService } from "./autonomous-run-service.js";
import type { AutonomousDecisionAuditRepository } from "./autonomous-decision-audit.js";
import { AdaptiveExplorationPolicyProvider, type AdaptiveExplorationPolicy } from "./adaptive-exploration-policy.js";

export type AutonomousExecutionInput = {
  candidates: OpportunityCandidateSource[];
  policy?: OpportunitySelectionPolicy;
  policiesByMarketplace?: OpportunitySelectionPoliciesByMarketplace;
  audience?: AudienceSegment[];
  platforms?: ContentPlatform[];
  scheduledAt?: string;
  idempotencyNamespace?: string;
  /** Use lightweight latest feedback for discovery-only previews; authoritative selection keeps full history. */
  feedbackHistoryMode?: "latest" | "full";
  /** Allow targeted eligibility refreshes to re-evaluate a previously completed product-offer pair. */
  excludeCompletedOpportunities?: boolean;
  /** Internal bounded evaluation mode: do not read or mutate adaptive exploration state. */
  disableAdaptiveExploration?: boolean;
  requirePublishableMedia?: boolean;
  requirePublishableVideo?: boolean;
  /** Product IDs with validated, persisted video assets discovered before final selection. */
  publishableVideoProductIds?: string[];
  /** Product IDs with validated, persisted image or video assets. */
  publishableMediaProductIds?: string[];
  /** Technical readiness score (0-100) derived from current verified product media. */
  mediaReadinessScores?: Record<string, number>;
  /** When false, autonomous runs may create drafts but must not schedule publication. */
  publicationEnabled?: boolean;
  /** Create content drafts without attaching unverified media or scheduling publication. */
  draftOnly?: boolean;
  requireCommissionSignal?: boolean;
  /** Maximum products per automatically grouped story; set to 1 to disable grouping. */
  storyMaxProducts?: number;
};
export type AutonomousExecutionOutcome = { productId: string; offerId?: string; score: number; status: "completed" | "failed"; idempotencyKey: string; result?: CampaignOrchestrationResult; error?: string };
export type AutonomousExecutionResult = { selected: ScoredOpportunity[]; rejected: Array<{ productId: string; score: number; reasons: string[] }>; audit: OpportunitySelectionAudit[]; outcomes: AutonomousExecutionOutcome[]; recoveredRunCount?: number };
const executionKey = (namespace: string, opportunity: ScoredOpportunity): string => `${namespace}:${opportunity.product.id}:${opportunity.offerId ?? "no-offer"}`;

export class AutonomousExecutionService {
  constructor(private readonly selector: AutonomousOpportunitySelector, private readonly orchestrator: CampaignOrchestrator, private readonly feedback?: AutonomousFeedbackProvider, private readonly autonomousRuns?: AutonomousRunService, private readonly decisionAudits?: AutonomousDecisionAuditRepository, private readonly adaptiveExploration?: AdaptiveExplorationPolicyProvider) {}

  async previewSelection(input: Omit<AutonomousExecutionInput, "candidates"> & { candidates: OpportunityCandidateSource[] }): Promise<Pick<AutonomousExecutionResult, "selected" | "rejected" | "audit">> {
    const namespace = input.idempotencyNamespace?.trim() || "autonomous-preview";
    const completedOpportunityKeys = this.autonomousRuns && input.excludeCompletedOpportunities !== false
      ? new Set(await this.autonomousRuns.listCompletedOpportunityKeys(input.candidates.flatMap((candidate) =>
          candidate.offers.map((candidateOffer) => ({ productId: candidate.product.id, offerId: candidateOffer.id }))
        )))
      : new Set<string>();
    const candidates = this.autonomousRuns
      ? input.candidates.map((candidate) => ({
          ...candidate,
          offers: candidate.offers.filter((candidateOffer) => !completedOpportunityKeys.has(`${candidate.product.id}:${candidateOffer.id}`))
        }))
      : input.candidates;
    const performance = this.feedback ? await this.feedback.getSignals({ observationKey: namespace, historyMode: input.feedbackHistoryMode ?? "full" }) : new Map();
    const adaptiveExplorationRates = this.adaptiveExploration && !input.disableAdaptiveExploration
      ? await this.adaptiveExploration.getRates(candidates, input.policy ?? {}, input.policiesByMarketplace ?? {}, performance)
      : new Map<string, number>();
    const selection = this.selector.select(
      candidates,
      { ...input.policy, requirePublishableMedia: input.requirePublishableMedia ?? input.policy?.requirePublishableMedia, requirePublishableVideo: input.requirePublishableVideo ?? input.policy?.requirePublishableVideo, requireCommissionSignal: input.requireCommissionSignal ?? input.policy?.requireCommissionSignal },
      performance,
      input.policiesByMarketplace,
      adaptiveExplorationRates,
      new Set(input.publishableVideoProductIds ?? []), new Set(input.publishableMediaProductIds ?? []), new Map(Object.entries(input.mediaReadinessScores ?? {}))
    );
    return { selected: selection.selected, rejected: selection.rejected, audit: selection.audit };
  }

  async runOnce(input: AutonomousExecutionInput): Promise<AutonomousExecutionResult> {
    const storyMaxProducts = input.storyMaxProducts ?? 3;
    if (!Number.isInteger(storyMaxProducts) || storyMaxProducts < 1 || storyMaxProducts > 10) {
      throw new Error("storyMaxProducts must be an integer between 1 and 10.");
    }
    const namespace = input.idempotencyNamespace?.trim() || "autonomous-execution";
    const cycleId = randomUUID();
    const performance = this.feedback ? await this.feedback.getSignals({ observationKey: namespace }) : new Map();
    const recoveredKeys = new Set<string>();
    const recoveredOpportunityKeys = new Set<string>();
    let recoveredRunCount = 0;
    // Recovery is not a bypass around current product selection. A previously
    // selected opportunity must still pass today's complete selection policy
    // before it can recreate or resume campaign/content artifacts.
    const recoveryAdaptiveExplorationRates = this.adaptiveExploration
      ? await this.adaptiveExploration.getRates(input.candidates, input.policy ?? {}, input.policiesByMarketplace ?? {}, performance)
      : new Map<string, number>();
    const currentlySelectedForRecovery = this.selector.select(
      input.candidates,
      {
        ...input.policy,
        requirePublishableMedia: input.requirePublishableMedia ?? input.policy?.requirePublishableMedia,
        requirePublishableVideo: input.requirePublishableVideo ?? input.policy?.requirePublishableVideo,
        requireCommissionSignal: input.requireCommissionSignal ?? input.policy?.requireCommissionSignal
      },
      performance,
      input.policiesByMarketplace,
      recoveryAdaptiveExplorationRates,
      new Set(input.publishableVideoProductIds ?? []), new Set(input.publishableMediaProductIds ?? []), new Map(Object.entries(input.mediaReadinessScores ?? {}))
    ).selected;
    if (this.autonomousRuns && !input.draftOnly) {
      const recoverable = await this.autonomousRuns.listRecoverable();
      const recoveredStoryGroups = new Set<string>();
      for (const run of recoverable) {
        const story = run.executionContext?.story;
        if (story) {
          // A durable Story manifest reserves every member while recovery is in
          // flight, even when another worker currently owns the primary claim.
          // Otherwise this cycle could select a secondary member independently
          // and create a second campaign with a different primary key.
          for (const member of story.members) {
            recoveredOpportunityKeys.add(`${member.productId}:${member.offerId}`);
          }
          if (recoveredStoryGroups.has(story.groupKey)) continue;
          recoveredStoryGroups.add(story.groupKey);
          let primaryRun = await this.autonomousRuns.findByIdempotencyKey(story.primaryIdempotencyKey);
          if (!primaryRun) {
            // A process can stop after accepting secondary runs but before the
            // primary insert. Reconstruct the missing primary from the durable
            // member manifest so the group cannot remain stranded forever.
            const primaryMember = story.members.find((member) =>
              member.idempotencyKey === story.primaryIdempotencyKey && member.role === "primary"
            );
            const primaryCandidate = primaryMember
              ? input.candidates.find((candidate) => candidate.product.id === primaryMember.productId)
              : undefined;
            const primaryOffer = primaryCandidate?.offers.find((offer) => offer.id === primaryMember?.offerId);
            if (!primaryMember || !primaryCandidate || !primaryOffer) continue;
            primaryRun = await this.autonomousRuns.accept({
              idempotencyKey: primaryMember.idempotencyKey,
              productId: primaryMember.productId,
              offerId: primaryMember.offerId,
              executionContext: {
                audience: run.executionContext?.audience ?? input.audience ?? [],
                platforms: run.executionContext?.platforms ?? [...new Set<ContentPlatform>(input.platforms ?? ["instagram", "tiktok"])],
                scheduledAt: run.executionContext?.scheduledAt,
                story
              }
            });
          }
          const resolvedMembers: Array<{ run: typeof primaryRun; candidate: OpportunityCandidateSource; offer: AffiliateOffer; opportunity: ScoredOpportunity }> = [];
          let completeManifest = true;
          for (const member of story.members) {
            const memberRun = await this.autonomousRuns.findByIdempotencyKey(member.idempotencyKey);
            const candidate = input.candidates.find((item) => item.product.id === member.productId);
            const offer = candidate?.offers.find((item) => item.id === member.offerId);
            const stillSelected = currentlySelectedForRecovery.some((item) => item.product.id === member.productId && item.offerId === member.offerId);
            if (!memberRun || memberRun.opportunityProductId !== member.productId || memberRun.offerId !== member.offerId || !candidate || !offer || !stillSelected || candidate.product.status !== "active" || !isExecutableAffiliateOffer(candidate.product.id, offer)) {
              completeManifest = false;
              break;
            }
            const signal = performance.get(candidate.product.marketplaceId + ":" + candidate.product.id) ?? performance.get(candidate.product.id);
            if (signal?.anomaly === "halt" || signal?.anomalyRecovery === "recovering") {
              completeManifest = false;
              break;
            }
            const opportunity = scoreOpportunity({ product: candidate.product, offers: [offer], audience: primaryRun.executionContext?.audience ?? input.audience });
            if (opportunity.offerId !== offer.id) {
              completeManifest = false;
              break;
            }
            resolvedMembers.push({ run: memberRun, candidate, offer, opportunity });
          }
          if (!completeManifest || resolvedMembers.length !== story.members.length) continue;
          const primary = resolvedMembers.find((item) => item.run.idempotencyKey === story.primaryIdempotencyKey);
          if (!primary) continue;
          const primarySignal = performance.get(primary.candidate.product.marketplaceId + ":" + primary.candidate.product.id) ?? performance.get(primary.candidate.product.id);
          if (primarySignal?.anomaly === "halt" || primarySignal?.anomalyRecovery === "recovering") continue;
          try {
            const result = await this.orchestrator.execute({
              opportunity: primary.opportunity,
              offer: primary.offer,
              product: primary.candidate.product,
              audience: primaryRun.executionContext?.audience ?? input.audience,
              platforms: primaryRun.executionContext?.platforms ?? input.platforms,
              scheduledAt: input.publicationEnabled === false ? undefined : (primaryRun.executionContext?.scheduledAt ?? input.scheduledAt),
              idempotencyKey: primaryRun.idempotencyKey,
              ...(resolvedMembers.length > 1 ? { storyProducts: resolvedMembers.filter((item) => item.run.idempotencyKey !== story.primaryIdempotencyKey).map((item) => {
                const manifestMember = story.members.find((member) => member.idempotencyKey === item.run.idempotencyKey)!;
                return { product: item.candidate.product, offer: item.offer, role: manifestMember.role === "primary" ? "recommendation" as const : manifestMember.role, position: manifestMember.position };
              }) } : {})
            });
            for (const item of resolvedMembers) {
              if (item.run.status !== "completed") {
                const claim = await this.autonomousRuns.claimProcessing(item.run.id);
                if (claim.acquired) {
                  await this.autonomousRuns.transition(item.run.id, "completed", { campaignId: result.campaign.id });
                }
              }
              // A Story member is counted as recovered only after its durable
              // run confirms completion against the same campaign. A competing
              // worker may own the claim, so a successful primary execution
              // alone is not proof that every secondary member was reconciled.
              const persisted = await this.autonomousRuns.findByIdempotencyKey(item.run.idempotencyKey);
              if (persisted?.status !== "completed" || persisted.campaignId !== result.campaign.id) continue;
              recoveredKeys.add(item.run.idempotencyKey);
              recoveredOpportunityKeys.add(`${item.candidate.product.id}:${item.offer.id}`);
              recoveredRunCount += 1;
            }
          } catch {
            // The primary run owns retry timing. Secondary members remain durable
            // and will re-enter recovery with the same manifest on a later cycle.
          }
          continue;
        }

        // Generated opportunity keys end with the product/offer binding. A legacy
        // or corrupted run whose key points at a different opportunity must not
        // be recovered as a standalone run (it may collide with a Story member).
        if (!run.idempotencyKey.endsWith(`:${run.opportunityProductId}:${run.offerId}`)) continue;
        const candidate = input.candidates.find((item) => item.product.id === run.opportunityProductId);
        if (!candidate) continue;
        const offer = candidate.offers.find((item) => item.id === run.offerId);
        if (!offer) {
          await this.autonomousRuns.markUnrecoverable(run.id, "The original affiliate offer is no longer available under the active marketplace account.");
          continue;
        }
        const stillSelected = currentlySelectedForRecovery.some((item) =>
          item.product.id === run.opportunityProductId && item.offerId === run.offerId
        );
        if (!stillSelected) continue;
        if (candidate.product.id !== run.opportunityProductId || candidate.product.status !== "active" || !isExecutableAffiliateOffer(candidate.product.id, offer)) {
          await this.autonomousRuns.markUnrecoverable(run.id, "The original product or affiliate offer is no longer eligible for autonomous execution.");
          continue;
        }
        const performanceSignal = performance.get(candidate.product.marketplaceId + ":" + candidate.product.id) ?? performance.get(candidate.product.id);
        if (performanceSignal?.anomaly === "halt" || performanceSignal?.anomalyRecovery === "recovering") continue;
        const context = run.executionContext;
        const scored = scoreOpportunity({ product: candidate.product, offers: [offer], audience: context?.audience ?? input.audience });
        if (scored.offerId !== run.offerId) continue;
        try {
          await this.orchestrator.execute({ opportunity: scored, offer, product: candidate.product, audience: context?.audience ?? input.audience, platforms: context?.platforms ?? input.platforms, scheduledAt: input.publicationEnabled === false ? undefined : (context?.scheduledAt ?? input.scheduledAt), idempotencyKey: run.idempotencyKey });
          recoveredKeys.add(run.idempotencyKey);
          recoveredOpportunityKeys.add(`${candidate.product.id}:${offer.id}`);
          recoveredRunCount += 1;
        } catch {
          // Keep the run recoverable for a later cycle; the orchestrator records the failure state.
        }
      }
    }
    const completedOpportunityKeys = this.autonomousRuns && input.excludeCompletedOpportunities !== false
      ? new Set(await this.autonomousRuns.listCompletedOpportunityKeys(input.candidates.flatMap((candidate) =>
          candidate.offers.map((candidateOffer) => ({ productId: candidate.product.id, offerId: candidateOffer.id }))
        )))
      : new Set<string>();
    const selectionCandidates = input.candidates.map((candidate) => ({
      ...candidate,
      offers: candidate.offers.filter((candidateOffer) => {
        const key = `${candidate.product.id}:${candidateOffer.id}`;
        return !recoveredOpportunityKeys.has(key) && !completedOpportunityKeys.has(key);
      })
    }));
    const adaptiveExplorationRates = this.adaptiveExploration
      ? await this.adaptiveExploration.getRates(selectionCandidates, input.policy ?? {}, input.policiesByMarketplace ?? {}, performance)
      : new Map<string, number>();
    const selection = this.selector.select(selectionCandidates, { ...input.policy, requirePublishableMedia: input.requirePublishableMedia ?? input.policy?.requirePublishableMedia, requirePublishableVideo: input.requirePublishableVideo ?? input.policy?.requirePublishableVideo, requireCommissionSignal: input.requireCommissionSignal ?? input.policy?.requireCommissionSignal }, performance, input.policiesByMarketplace, adaptiveExplorationRates, new Set(input.publishableVideoProductIds ?? []), new Set(input.publishableMediaProductIds ?? []), new Map(Object.entries(input.mediaReadinessScores ?? {})));
    const auditByProductId = new Map<string, OpportunitySelectionAudit>();
    if (this.decisionAudits) {
      const createdAt = new Date().toISOString();
      const audits = selection.audit.map((audit) => {
        const signal = performance.get(audit.marketplaceId + ":" + audit.productId) ?? performance.get(audit.productId);
        return {
          ...audit,
          cycleId,
          createdAt,
          performanceRegime: signal?.regime,
          performanceRegimeConfidence: signal?.regimeConfidence,
          recovery: signal ? {
            anomaly: signal.anomaly ?? "none",
            recoveryState: signal.anomalyRecovery ?? "none",
            recoveryClicks: signal.recoveryClicks ?? 0,
            recoveryEvidenceScore: signal.recoveryEvidenceScore ?? 0,
            recoveryEpisodeId: signal.recoveryEpisodeId,
            episodeMetrics: signal.recoveryEpisodeMetrics,
            policy: signal.recoveryPolicy
          } : undefined
        };
      });
      await this.decisionAudits.saveMany(audits);
      for (const audit of audits) auditByProductId.set(audit.productId, audit);
    }
    const candidatesByOpportunity = new Map(
      selectionCandidates.flatMap((candidate) =>
        candidate.offers.map((offer) => [`${candidate.product.id}:${offer.id}`, { candidate, offer }] as const)
      )
    );
    const outcomes: AutonomousExecutionOutcome[] = [];
    const executable: Array<{ opportunity: ScoredOpportunity; offer: AffiliateOffer; idempotencyKey: string }> = [];
    for (const opportunity of selection.selected) {
      const performanceSignal = performance.get(opportunity.product.marketplaceId + ":" + opportunity.product.id) ?? performance.get(opportunity.product.id);
      const idempotencyKey = executionKey(namespace, opportunity);
      if (performanceSignal?.anomaly === "halt") {
        const error = "Autonomous execution blocked by active performance anomaly cooldown.";
        outcomes.push({ productId: opportunity.product.id, offerId: opportunity.offerId, score: opportunity.score, status: "failed", idempotencyKey, error });
        const audit = auditByProductId.get(opportunity.product.id);
        if (audit && this.decisionAudits) await this.decisionAudits.updateOutcome(audit.auditId, { offerId: opportunity.offerId, status: "failed", error, observedAt: new Date().toISOString() });
        continue;
      }
      if (recoveredKeys.has(idempotencyKey)) continue;
      const resolved = opportunity.offerId
        ? candidatesByOpportunity.get(`${opportunity.product.id}:${opportunity.offerId}`)
        : undefined;
      const offer = resolved?.offer;
      if (!offer || !isExecutableAffiliateOffer(opportunity.product.id, offer)) {
        const error = !offer
          ? "Selected opportunity has no matching affiliate offer."
          : "Selected affiliate offer is not executable or is not bound to the selected product.";
        outcomes.push({ productId: opportunity.product.id, offerId: opportunity.offerId, score: opportunity.score, status: "failed", idempotencyKey, error });
        const audit = auditByProductId.get(opportunity.product.id);
        if (audit && this.decisionAudits) await this.decisionAudits.updateOutcome(audit.auditId, { offerId: opportunity.offerId, status: "failed", error, observedAt: new Date().toISOString() });
        continue;
      }
      executable.push({ opportunity, offer, idempotencyKey });
    }

    // Group only products with an explicit shared category and marketplace. Missing
    // categories stay single-product so unrelated items are never combined by guess.
    const grouped = new Map<string, typeof executable>();
    for (const item of executable) {
      const category = item.opportunity.product.category?.trim().toLowerCase();
      const key = category
        ? `${item.opportunity.product.marketplaceId}:category:${category}`
        : `product:${item.opportunity.product.id}`;
      const group = grouped.get(key) ?? [];
      group.push(item);
      grouped.set(key, group);
    }
    const executionGroups = [...grouped.values()].flatMap((group) => {
      const chunks: typeof executable[] = [];
      for (let index = 0; index < group.length; index += storyMaxProducts) {
        chunks.push(group.slice(index, index + storyMaxProducts));
      }
      return chunks;
    });

    for (const group of executionGroups) {
      const primary = group[0];
      if (!primary) continue;
      const storyProducts = group.slice(1).map((item, index) => ({
        product: item.opportunity.product,
        offer: item.offer,
        role: "recommendation" as const,
        position: index + 1
      }));
      const storyManifest = group.length > 1 ? {
        groupKey: `story:${primary.idempotencyKey}`,
        primaryIdempotencyKey: primary.idempotencyKey,
        members: group.map((item, index) => ({
          productId: item.opportunity.product.id,
          offerId: item.offer.id,
          idempotencyKey: item.idempotencyKey,
          role: index === 0 ? "primary" as const : "recommendation" as const,
          position: index
        }))
      } : undefined;
      if (this.autonomousRuns && !input.draftOnly && storyManifest) {
        // Accept secondary members first and the primary last. A crash during
        // acceptance therefore cannot expose a recoverable primary without its
        // complete durable member set.
        let manifestConsistent = true;
        const membersToAccept = [...storyManifest.members.slice(1), storyManifest.members[0]!];
        for (const member of membersToAccept) {
          const persisted = await this.autonomousRuns.accept({
            idempotencyKey: member.idempotencyKey,
            productId: member.productId,
            offerId: member.offerId,
            executionContext: {
              audience: input.audience ?? [],
              platforms: [...new Set<ContentPlatform>(input.platforms ?? ["instagram", "tiktok"])],
              scheduledAt: input.publicationEnabled === false ? undefined : input.scheduledAt,
              story: storyManifest
            }
          });
          const persistedStory = persisted.executionContext?.story;
          if (persisted.opportunityProductId !== member.productId || persisted.offerId !== member.offerId ||
              !persistedStory || persistedStory.groupKey !== storyManifest.groupKey ||
              persistedStory.primaryIdempotencyKey !== storyManifest.primaryIdempotencyKey ||
              JSON.stringify(persistedStory.members) !== JSON.stringify(storyManifest.members)) {
            manifestConsistent = false;
          }
        }
        if (!manifestConsistent) {
          const error = "The existing autonomous run is bound to a different or incomplete Story manifest; execution was stopped to prevent campaign duplication.";
          for (const item of group) {
            outcomes.push({ productId: item.opportunity.product.id, offerId: item.offer.id, score: item.opportunity.score, status: "failed", idempotencyKey: item.idempotencyKey, error });
          }
          continue;
        }
      }
      try {
        const result = await this.orchestrator.execute({
          opportunity: primary.opportunity,
          offer: primary.offer,
          product: primary.opportunity.product,
          audience: input.audience,
          platforms: input.platforms,
          scheduledAt: input.publicationEnabled === false ? undefined : input.scheduledAt,
          idempotencyKey: primary.idempotencyKey,
          draftOnly: input.draftOnly === true,
          ...(storyProducts.length ? { storyProducts } : {})
        });
        if (this.autonomousRuns && storyManifest) {
          for (const member of storyManifest.members) {
            if (member.idempotencyKey === storyManifest.primaryIdempotencyKey) continue;
            const memberRun = await this.autonomousRuns.findByIdempotencyKey(member.idempotencyKey);
            if (memberRun && memberRun.status !== "completed") {
              const claim = await this.autonomousRuns.claimProcessing(memberRun.id);
              if (claim.acquired) await this.autonomousRuns.transition(memberRun.id, "completed", { campaignId: result.campaign.id });
            }
          }
        }
        for (const item of group) {
          outcomes.push({ productId: item.opportunity.product.id, offerId: item.offer.id, score: item.opportunity.score, status: "completed", idempotencyKey: item.idempotencyKey, result });
          const audit = auditByProductId.get(item.opportunity.product.id);
          if (audit && this.decisionAudits) await this.decisionAudits.updateOutcome(audit.auditId, { offerId: item.offer.id, status: "completed", campaignId: result.campaign.id, observedAt: new Date().toISOString() });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const item of group) {
          outcomes.push({ productId: item.opportunity.product.id, offerId: item.offer.id, score: item.opportunity.score, status: "failed", idempotencyKey: item.idempotencyKey, error: message });
          const audit = auditByProductId.get(item.opportunity.product.id);
          if (audit && this.decisionAudits) await this.decisionAudits.updateOutcome(audit.auditId, { offerId: item.offer.id, status: "failed", error: message, observedAt: new Date().toISOString() });
        }
      }
    }
    return { selected: selection.selected, rejected: selection.rejected, audit: selection.audit, outcomes, recoveredRunCount };
  }
}
export type AutonomousExecutionCandidate = OpportunityCandidateSource & { product: Product; offers: AffiliateOffer[] };
