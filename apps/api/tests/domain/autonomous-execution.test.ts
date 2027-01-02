import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AffiliateOffer, Product } from "@affiliateos/shared";
import { AutonomousExecutionService } from "../../src/domain/autonomous-execution.js";
import { AutonomousOpportunitySelector } from "../../src/domain/autonomous-opportunity.js";
import type { CampaignOrchestrator, CampaignOrchestrationResult } from "../../src/domain/campaign-orchestrator.js";
import type { ScoredOpportunity } from "../../src/domain/opportunity-scoring.js";

const product: Product = {
  id: "product-1", marketplaceId: "marketplace-1", externalProductId: "external-1", name: "Demo Product",
  priceCents: 10000, currency: "USD", reviewCount: 100, soldCount: 500, productUrl: "https://example.com/product", status: "active",
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};

const offer: AffiliateOffer = {
  id: "offer-1", affiliateAccountId: "affiliate-account-1", productId: product.id, externalOfferId: "external-offer-1",
  status: "active", affiliateLinkStatus: "active", affiliateUrl: "https://example.com/affiliate", commissionRateBps: 1200,
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};

const opportunity = {
  product,
  offerId: offer.id,
  score: 80,
  breakdown: { commission: 80, demand: 80, audienceFit: 80, socialProof: 80, priceAppeal: 80, availability: 80, confidence: 80 },
  reasons: ["Strong commission", "Strong demand"]
} as ScoredOpportunity;

const orchestrationResult = { campaign: { id: "campaign-story-1" } } as CampaignOrchestrationResult;

describe("AutonomousExecutionService", () => {
  it("excludes completed opportunities from preview selection", async () => {
    const completedRuns = {
      hasCompletedOpportunity: async () => { throw new Error("single-opportunity lookup should not be used"); },
      listCompletedOpportunityKeys: async (opportunities: Array<{ productId: string; offerId: string }>) =>
        opportunities.map(({ productId, offerId }) => `${productId}:${offerId}`)
    };
    const service = new AutonomousExecutionService(
      new AutonomousOpportunitySelector(),
      {} as CampaignOrchestrator,
      undefined,
      completedRuns as never
    );

    const result = await service.previewSelection({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 40, maximumResults: 1 }
    });

    assert.equal(result.selected.length, 0);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]?.reasons.includes("No affiliate offer selected"), true);
  });

  it("allows targeted previews to re-evaluate completed opportunities when explicitly requested", async () => {
    const completedRuns = {
      hasCompletedOpportunity: async () => { throw new Error("single-opportunity lookup should not be used"); },
      listCompletedOpportunityKeys: async (opportunities: Array<{ productId: string; offerId: string }>) =>
        opportunities.map(({ productId, offerId }) => `${productId}:${offerId}`)
    };
    const service = new AutonomousExecutionService(
      new AutonomousOpportunitySelector(),
      {} as CampaignOrchestrator,
      undefined,
      completedRuns as never
    );

    const result = await service.previewSelection({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 40, maximumResults: 1 },
      excludeCompletedOpportunities: false
    });

    assert.equal(result.selected.length, 1);
    assert.equal(result.selected[0]?.offerId, offer.id);
    assert.equal(result.rejected.length, 0);
  });

  it("can execute a completed opportunity again when explicitly requested for recovery", async () => {
    const completedRuns = {
      listRecoverable: async () => [],
      listCompletedOpportunityKeys: async (opportunities: Array<{ productId: string; offerId: string }>) =>
        opportunities.map(({ productId, offerId }) => `${productId}:${offerId}`)
    };
    const calls: string[] = [];
    const orchestrator = {
      execute: async (input: { offer: AffiliateOffer; idempotencyKey?: string }) => {
        calls.push(input.offer.id);
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(
      new AutonomousOpportunitySelector(),
      orchestrator,
      undefined,
      completedRuns as never
    );

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 40, maximumResults: 1 },
      excludeCompletedOpportunities: false,
      platforms: ["instagram"]
    });

    assert.equal(result.selected.length, 1);
    assert.equal(result.outcomes[0]?.status, "completed");
    assert.deepEqual(calls, [offer.id]);
  });

  it("selects opportunities and executes each selected offer with a deterministic key", async () => {
    const calls: Array<{ offerId: string; idempotencyKey?: string }> = [];
    const orchestrator = {
      execute: async (input: { offer: AffiliateOffer; idempotencyKey?: string }) => {
        calls.push({ offerId: input.offer.id, idempotencyKey: input.idempotencyKey });
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator);

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 40, maximumResults: 1 },
      idempotencyNamespace: "cycle-1"
    });

    assert.equal(result.selected.length, 1);
    assert.deepEqual(result.outcomes.map(({ status, idempotencyKey }) => ({ status, idempotencyKey })), [
      { status: "completed", idempotencyKey: "cycle-1:product-1:offer-1" }
    ]);
    assert.deepEqual(calls, [{ offerId: "offer-1", idempotencyKey: "cycle-1:product-1:offer-1" }]);
  });

  it("continues executing later selected opportunities when one orchestration fails", async () => {
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Product" };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const calls: string[] = [];
    const orchestrator = {
      execute: async (input: { product: Product }) => {
        calls.push(input.product.id);
        if (input.product.id === product.id) throw new Error("temporary orchestration failure");
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const selector = {
      select: () => ({
        selected: [opportunity, { ...opportunity, product: product2, offerId: offer2.id } as ScoredOpportunity],
        rejected: []
      })
    } as unknown as AutonomousOpportunitySelector;
    const service = new AutonomousExecutionService(selector, orchestrator);

    const result = await service.runOnce({ candidates: [{ product, offers: [offer] }, { product: product2, offers: [offer2] }] });

    assert.deepEqual(calls, ["product-1", "product-2"]);
    assert.equal(result.outcomes[0]?.status, "failed");
    assert.equal(result.outcomes[0]?.error, "temporary orchestration failure");
    assert.equal(result.outcomes[1]?.status, "completed");
  });

  it("recovers a persisted run using its original execution context", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-cycle:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      executionContext: { audience: ["electronics"], platforms: ["instagram"], scheduledAt: "2026-09-21T12:00:00.000Z" },
      now: new Date("2026-09-20T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "failed", { error: "worker interrupted" }, new Date("2026-09-20T09:01:00.000Z"));

    const calls: Array<{ audience?: string[]; platforms?: string[]; scheduledAt?: string; idempotencyKey?: string }> = [];
    const orchestrator = {
      execute: async (input: { audience?: string[]; platforms?: string[]; scheduledAt?: string; idempotencyKey?: string }) => {
        calls.push(input);
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 0 },
      audience: ["beauty"],
      platforms: ["tiktok"],
      scheduledAt: "2026-09-22T12:00:00.000Z",
      idempotencyNamespace: "new-cycle"
    });

    assert.equal(result.recoveredRunCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.audience?.join(","), "electronics");
    assert.equal(calls[0]?.platforms?.join(","), "instagram");
    assert.equal(calls[0]?.scheduledAt, "2026-09-21T12:00:00.000Z");
    assert.equal(calls[0]?.idempotencyKey, "previous-cycle:product-1:offer-1");
  });

  it("does not recover or create content when an old opportunity no longer passes current selection", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-cycle:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      executionContext: { platforms: ["instagram"] },
      now: new Date("2026-10-20T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "failed", { error: "previous orchestration interrupted" }, new Date("2026-10-20T09:01:00.000Z"));

    let orchestratorCalls = 0;
    const orchestrator = {
      execute: async () => { orchestratorCalls += 1; return orchestrationResult; }
    } as unknown as CampaignOrchestrator;
    const selector = {
      select: () => ({ selected: [], rejected: [{ productId: product.id, score: 20, reasons: ["Score is below current minimum"] }], audit: [] })
    } as unknown as AutonomousOpportunitySelector;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 60, requireCommissionSignal: true },
      idempotencyNamespace: "current-cycle",
      publicationEnabled: false
    });

    assert.equal(result.recoveredRunCount, 0);
    assert.equal(orchestratorCalls, 0, "recovery must not call campaign/content orchestration for a rejected product");
    assert.equal(result.outcomes.length, 0);
    assert.equal((await runService.findById(accepted.id))?.status, "failed");
  });

  it("terminalizes recoverable runs when their original offer is no longer available", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-cycle:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      executionContext: { audience: ["electronics"], platforms: ["instagram"] },
      now: new Date("2026-10-08T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "failed", { error: "previous offer unavailable" }, new Date("2026-10-08T09:01:00.000Z"));

    const orchestrator = { execute: async () => orchestrationResult } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product, offers: [] }],
      idempotencyNamespace: "current-cycle",
      publicationEnabled: false
    });

    assert.equal(result.recoveredRunCount, 0);
    const stored = await runService.findById(accepted.id);
    assert.equal(stored.status, "failed");
    assert.equal(stored.attemptCount, 8);
    assert.match(stored.lastError ?? "", /no longer available under the active marketplace account/);
    assert.equal((await runService.listRecoverable(new Date("2026-10-27T00:00:00.000Z"))).length, 0);
  });

  it("does not restore a stale scheduled publication time when recovering in draft-only mode", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-scheduled-run:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      executionContext: { audience: ["electronics"], platforms: ["instagram"], scheduledAt: "2026-10-20T12:00:00.000Z" },
      now: new Date("2026-10-20T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "failed", { error: "no publishable destination" }, new Date("2026-10-20T09:01:00.000Z"));

    const scheduledValues: Array<string | undefined> = [];
    const orchestrator = {
      execute: async (input: { scheduledAt?: string }) => {
        scheduledValues.push(input.scheduledAt);
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 0 },
      idempotencyNamespace: "draft-only-cycle",
      publicationEnabled: false,
      requirePublishableMedia: false
    });

    assert.equal(result.recoveredRunCount, 1);
    assert.equal(scheduledValues.length, 1, "a recovered opportunity must not be executed again under a new cycle key");
    assert.ok(scheduledValues.every((value) => value === undefined));
  });

  it("skips an opportunity already completed in an earlier autonomous cycle", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-cycle:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      now: new Date("2026-10-20T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "processing", {}, new Date("2026-10-20T09:01:00.000Z"));
    await runService.transition(accepted.id, "completed", {}, new Date("2026-10-20T09:02:00.000Z"));

    let orchestratorCalls = 0;
    const orchestrator = {
      execute: async () => { orchestratorCalls += 1; return orchestrationResult; }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }],
      policy: { minimumScore: 40, maximumResults: 1 },
      idempotencyNamespace: "next-cycle"
    });

    assert.equal(orchestratorCalls, 0);
    assert.equal(result.selected.length, 0);
    assert.equal(result.outcomes.length, 0);
  });

  it("does not recover persisted runs while the product is in anomaly halt or recovery", async () => {
    for (const anomaly of ["halt", undefined] as const) {
      const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
      const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
      const accepted = await runService.accept({
        idempotencyKey: "previous-cycle:product-1:offer-1",
        productId: product.id,
        offerId: offer.id,
        executionContext: { audience: ["electronics"] },
        now: new Date("2026-09-20T09:00:00.000Z")
      });
      await runService.transition(accepted.id, "failed", { error: "worker interrupted" }, new Date("2026-09-20T09:01:00.000Z"));

      const calls: string[] = [];
      const orchestrator = {
        execute: async () => { calls.push("executed"); return orchestrationResult; }
      } as unknown as CampaignOrchestrator;
      const feedback = {
        getSignals: async () => new Map([[product.id, {
          anomaly,
          anomalyRecovery: anomaly === "halt" ? "none" : "recovering"
        }]])
      };
      const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, feedback, runService);

      const result = await service.runOnce({ candidates: [{ product, offers: [offer] }] });

      assert.equal(result.recoveredRunCount, 0);
      assert.deepEqual(calls, []);
    }
  });

  it("skips recovery when the persisted product is no longer active", async () => {
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const accepted = await runService.accept({
      idempotencyKey: "previous-cycle:product-1:offer-1",
      productId: product.id,
      offerId: offer.id,
      executionContext: { audience: ["electronics"] },
      now: new Date("2026-09-20T09:00:00.000Z")
    });
    await runService.transition(accepted.id, "failed", { error: "worker interrupted" }, new Date("2026-09-20T09:01:00.000Z"));

    const orchestrator = {
      execute: async () => orchestrationResult
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), orchestrator, undefined, runService);
    const inactiveProduct = { ...product, status: "inactive" as const };

    const result = await service.runOnce({
      candidates: [{ product: inactiveProduct, offers: [offer] }],
      idempotencyNamespace: "new-cycle"
    });

    assert.equal(result.recoveredRunCount, 0);
  });

  it("resolves the selected offer from duplicate product candidates without mixing offers", async () => {
    const alternateOffer = { ...offer, id: "offer-2", externalOfferId: "external-offer-2", commissionRateBps: 1800 };
    const calls: string[] = [];
    const selector = {
      select: () => ({ selected: [{ ...opportunity, offerId: alternateOffer.id }], rejected: [] })
    } as unknown as AutonomousOpportunitySelector;
    const orchestrator = {
      execute: async (input: { offer: AffiliateOffer }) => {
        calls.push(input.offer.id);
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator);

    const result = await service.runOnce({
      candidates: [
        { product, offers: [offer] },
        { product, offers: [alternateOffer] }
      ]
    });

    assert.equal(result.outcomes[0]?.status, "completed");
    assert.deepEqual(calls, ["offer-2"]);
  });

  it("resolves multiple selected products to their own offers", async () => {
    const product2 = { ...product, id: "product-2", externalProductId: "external-2" };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id } as ScoredOpportunity;
    const calls: string[] = [];
    const selector = { select: () => ({ selected: [opportunity, opportunity2], rejected: [] }) } as unknown as AutonomousOpportunitySelector;
    const orchestrator = {
      execute: async (input: { product: Product; offer: AffiliateOffer }) => { calls.push(input.product.id + ":" + input.offer.id); return orchestrationResult; }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator);
    const result = await service.runOnce({
      candidates: [{ product, offers: [offer] }, { product: product2, offers: [offer2] }],
      idempotencyNamespace: "cycle-2"
    });
    assert.equal(result.outcomes.every((item) => item.status === "completed"), true);
    assert.deepEqual(calls, ["product-1:offer-1", "product-2:offer-2"]);
  });

  it("groups selected products from the same marketplace and category into one story", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const calls: Array<{ productId: string; storyProducts?: Array<{ product: Product; offer: AffiliateOffer; role: string; position: number }> }> = [];
    const selector = { select: (candidates: Array<{ product: Product; offers: AffiliateOffer[] }>) => ({ selected: candidates.flatMap((candidate) => candidate.offers.map((candidateOffer) => candidate.product.id === product1.id && candidateOffer.id === offer1.id ? opportunity1 : opportunity2)), rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const orchestrator = {
      execute: async (input: { product: Product; storyProducts?: Array<{ product: Product; offer: AffiliateOffer; role: "primary" | "recommendation" | "alternative" | "comparison"; position: number }> }) => {
        calls.push({ productId: input.product.id, storyProducts: input.storyProducts });
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator);
    const result = await service.runOnce({
      candidates: [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }],
      storyMaxProducts: 3,
      idempotencyNamespace: "story-cycle"
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.productId, product1.id);
    assert.deepEqual(calls[0]?.storyProducts?.map((item) => item.product.id), [product2.id]);
    assert.equal(result.outcomes.length, 2);
    assert.equal(result.outcomes.every((item) => item.status === "completed"), true);
  });

  it("recovers a durable multi-product story through one primary run after an interrupted attempt", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const selector = { select: (candidates: Array<{ product: Product; offers: AffiliateOffer[] }>) => ({ selected: candidates.flatMap((candidate) => candidate.offers.map((candidateOffer) => candidate.product.id === product1.id && candidateOffer.id === offer1.id ? opportunity1 : opportunity2)), rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const calls: Array<{ productId: string; storyProducts?: Array<{ product: Product; offer: AffiliateOffer }> }> = [];
    let shouldFail = true;
    const orchestrator = {
      execute: async (input: { product: Product; storyProducts?: Array<{ product: Product; offer: AffiliateOffer }> }) => {
        calls.push({ productId: input.product.id, storyProducts: input.storyProducts });
        if (shouldFail) {
          shouldFail = false;
          throw new Error("simulated interruption after durable member acceptance");
        }
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);
    const candidates = [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }];

    const interrupted = await service.runOnce({ candidates, idempotencyNamespace: "story-recovery", storyMaxProducts: 3 });
    assert.equal(interrupted.outcomes.every((item) => item.status === "failed"), true);
    const acceptedRuns = await runService.list({ limit: 10 });
    assert.equal(acceptedRuns.length, 2);
    assert.equal(acceptedRuns.every((run) => run.status === "accepted"), true);
    assert.ok(acceptedRuns.every((run) => run.executionContext?.story?.members.length === 2));

    const recovered = await service.runOnce({ candidates, idempotencyNamespace: "story-recovery", storyMaxProducts: 3 });
    assert.equal(recovered.recoveredRunCount, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.productId, product1.id);
    assert.deepEqual(calls[1]?.storyProducts?.map((item) => item.product.id), [product2.id]);
    const completedRuns = await runService.list({ status: "completed", limit: 10 });
    assert.equal(completedRuns.length, 2);
    assert.equal(new Set(completedRuns.map((run) => run.campaignId)).size, 1);

    const repeated = await service.runOnce({ candidates, idempotencyNamespace: "story-recovery", storyMaxProducts: 3 });
    assert.equal(repeated.recoveredRunCount, 0);
    assert.equal(calls.length, 2, "completed Story members must not create another campaign on a later cycle");
  });

  it("counts only Story members durably completed in the recovered campaign", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const selector = { select: (candidates: Array<{ product: Product; offers: AffiliateOffer[] }>) => ({ selected: candidates.flatMap((candidate) => candidate.offers.map((candidateOffer) => candidate.product.id === product1.id && candidateOffer.id === offer1.id ? opportunity1 : opportunity2)), rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    let shouldFail = true;
    const orchestrator = {
      execute: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("simulated interruption after Story acceptance");
        }
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);
    const candidates = [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }];
    await service.runOnce({ candidates, idempotencyNamespace: "story-partial-recovery", storyMaxProducts: 3 });

    const secondaryKey = "story-partial-recovery:product-2:offer-2";
    const secondary = await runService.findByIdempotencyKey(secondaryKey);
    assert.ok(secondary);
    const originalClaim = runService.claimProcessing.bind(runService);
    runService.claimProcessing = async (id, now) => {
      if (id === secondary.id) return { run: await runService.findById(id), acquired: false };
      return originalClaim(id, now);
    };

    const recovered = await service.runOnce({ candidates, idempotencyNamespace: "story-partial-recovery", storyMaxProducts: 3 });
    assert.equal(recovered.recoveredRunCount, 1, "only the primary run was durably completed by this recovery");
    const primary = await runService.findByIdempotencyKey("story-partial-recovery:product-1:offer-1");
    const secondaryAfter = await runService.findById(secondary.id);
    assert.equal(primary?.status, "completed");
    assert.equal(primary?.campaignId, orchestrationResult.campaign.id);
    assert.equal(secondaryAfter.status, "accepted", "a secondary member not claimed by this worker must not be counted as recovered");
  });

  it("reserves every Story member when another worker owns the primary recovery claim", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const selector = { select: (candidates: Array<{ product: Product; offers: AffiliateOffer[] }>) => ({ selected: candidates.flatMap((candidate) => candidate.offers.map((candidateOffer) => candidate.product.id === product1.id && candidateOffer.id === offer1.id ? opportunity1 : opportunity2)), rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const primaryKey = "story-concurrent:product-1:offer-1";
    const secondaryKey = "story-concurrent:product-2:offer-2";
    const story = {
      groupKey: `story:${primaryKey}`,
      primaryIdempotencyKey: primaryKey,
      members: [
        { productId: product1.id, offerId: offer1.id, idempotencyKey: primaryKey, role: "primary" as const, position: 0 },
        { productId: product2.id, offerId: offer2.id, idempotencyKey: secondaryKey, role: "recommendation" as const, position: 1 }
      ]
    };
    const primary = await runService.accept({ idempotencyKey: primaryKey, productId: product1.id, offerId: offer1.id, executionContext: { audience: [], platforms: ["instagram"], story } });
    await runService.accept({ idempotencyKey: secondaryKey, productId: product2.id, offerId: offer2.id, executionContext: { audience: [], platforms: ["instagram"], story } });
    await runService.claimProcessing(primary.id);

    let calls = 0;
    const orchestrator = {
      execute: async () => { calls += 1; throw new Error("primary claim is owned by another worker"); }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);
    const result = await service.runOnce({
      candidates: [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }],
      idempotencyNamespace: "story-concurrent",
      storyMaxProducts: 3
    });

    assert.equal(calls, 1, "reserved Story members must not be independently reselected during recovery");
    assert.equal(result.recoveredRunCount, 0);
    assert.equal(result.outcomes.length, 0, "reserved Story members must not enter a new execution group");
  });

  it("reconstructs a missing primary run when a crash interrupts Story member acceptance", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const selector = { select: () => ({ selected: [opportunity1, opportunity2], rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const primaryKey = "story-partial:product-1:offer-1";
    const secondaryKey = "story-partial:product-2:offer-2";
    const story = {
      groupKey: `story:${primaryKey}`,
      primaryIdempotencyKey: primaryKey,
      members: [
        { productId: product1.id, offerId: offer1.id, idempotencyKey: primaryKey, role: "primary" as const, position: 0 },
        { productId: product2.id, offerId: offer2.id, idempotencyKey: secondaryKey, role: "recommendation" as const, position: 1 }
      ]
    };
    await runService.accept({
      idempotencyKey: secondaryKey,
      productId: product2.id,
      offerId: offer2.id,
      executionContext: { audience: [], platforms: ["instagram"], story }
    });
    const calls: Array<{ productId: string; storyProducts?: Array<{ product: Product; offer: AffiliateOffer }> }> = [];
    const orchestrator = {
      execute: async (input: { product: Product; storyProducts?: Array<{ product: Product; offer: AffiliateOffer }> }) => {
        calls.push({ productId: input.product.id, storyProducts: input.storyProducts });
        return orchestrationResult;
      }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);

    const recovered = await service.runOnce({
      candidates: [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }],
      idempotencyNamespace: "story-partial",
      storyMaxProducts: 3
    });

    assert.equal(recovered.recoveredRunCount, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.productId, product1.id);
    assert.deepEqual(calls[0]?.storyProducts?.map((item) => item.product.id), [product2.id]);
    const completedRuns = await runService.list({ status: "completed", limit: 10 });
    assert.equal(completedRuns.length, 2);
    assert.equal(new Set(completedRuns.map((run) => run.campaignId)).size, 1);
  });

  it("stops Story execution when an existing idempotency key is bound to another product", async () => {
    const product1 = { ...product, category: "Beauty" };
    const product2 = { ...product, id: "product-2", externalProductId: "external-2", name: "Second Beauty Product", category: "beauty" };
    const offer1 = { ...offer, productId: product1.id };
    const offer2 = { ...offer, id: "offer-2", productId: product2.id, externalOfferId: "external-offer-2" };
    const opportunity1 = { ...opportunity, product: product1, offerId: offer1.id } as ScoredOpportunity;
    const opportunity2 = { ...opportunity, product: product2, offerId: offer2.id, score: 75 } as ScoredOpportunity;
    const selector = { select: () => ({ selected: [opportunity1, opportunity2], rejected: [], audit: [] }) } as unknown as AutonomousOpportunitySelector;
    const runRepository = new (await import("../../src/domain/autonomous-run.js")).InMemoryAutonomousRunRepository();
    const runService = new (await import("../../src/domain/autonomous-run-service.js")).AutonomousRunService(runRepository);
    const secondaryKey = "story-binding:product-2:offer-2";
    await runService.accept({
      idempotencyKey: secondaryKey,
      productId: product1.id,
      offerId: offer1.id,
      executionContext: { audience: [], platforms: ["instagram"] }
    });
    const calls: string[] = [];
    const orchestrator = {
      execute: async (input: { product: Product }) => { calls.push(input.product.id); return orchestrationResult; }
    } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, runService);

    const result = await service.runOnce({
      candidates: [{ product: product1, offers: [offer1] }, { product: product2, offers: [offer2] }],
      idempotencyNamespace: "story-binding",
      storyMaxProducts: 3
    });

    assert.deepEqual(calls, [], "a colliding idempotency key must not execute a partial Story");
    assert.equal(result.outcomes.length, 2);
    assert.ok(result.outcomes.every((outcome) => outcome.status === "failed"));
    const persisted = await runService.findByIdempotencyKey(secondaryKey);
    assert.equal(persisted?.opportunityProductId, product1.id);
    assert.equal(persisted?.offerId, offer1.id);
  });

  it("rejects invalid story product limits", async () => {
    const service = new AutonomousExecutionService(new AutonomousOpportunitySelector(), { execute: async () => orchestrationResult } as unknown as CampaignOrchestrator);
    await assert.rejects(
      () => service.runOnce({ candidates: [], storyMaxProducts: 11 }),
      /storyMaxProducts must be an integer between 1 and 10/
    );
  });

  it("fails a selected opportunity when its offer cannot be resolved", async () => {
    const selector = {
      select: () => ({ selected: [opportunity], rejected: [] })
    } as unknown as AutonomousOpportunitySelector;
    const orchestrator = { execute: async () => orchestrationResult } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator);

    const result = await service.runOnce({ candidates: [{ product, offers: [] }] });

    assert.equal(result.outcomes[0]?.status, "failed");
    assert.equal(result.outcomes[0]?.error, "Selected opportunity has no matching affiliate offer.");
  });

  it("uses lightweight feedback history only when explicitly requested for a preview", async () => {
    const historyModes: Array<string | undefined> = [];
    const feedback = {
      getSignals: async (context?: { observationKey?: string; historyMode?: "latest" | "full" }) => {
        historyModes.push(context?.historyMode);
        return new Map();
      }
    };
    const service = new AutonomousExecutionService(
      new AutonomousOpportunitySelector(),
      {} as CampaignOrchestrator,
      feedback
    );

    await service.previewSelection({
      candidates: [],
      idempotencyNamespace: "discovery-preview",
      feedbackHistoryMode: "latest"
    });
    await service.previewSelection({
      candidates: [],
      idempotencyNamespace: "media-ready-preview",
      feedbackHistoryMode: "full"
    });
    await service.previewSelection({
      candidates: [],
      idempotencyNamespace: "default-preview"
    });

    assert.deepEqual(historyModes, ["latest", "full", "full"]);
  });

  it("uses a unique decision audit cycle ID while keeping the idempotency namespace stable", async () => {
    const cycleIds: string[] = [];
    const decisionAudits = {
      saveMany: async (audits: Array<{ cycleId: string }>) => { cycleIds.push(...audits.map((audit) => audit.cycleId)); },
      updateOutcome: async () => undefined
    };
    const selector = {
      select: () => ({ selected: [opportunity], rejected: [], audit: [{ productId: product.id, marketplaceId: product.marketplaceId, score: opportunity.score, reasons: opportunity.reasons }] })
    } as unknown as AutonomousOpportunitySelector;
    const orchestrator = { execute: async () => orchestrationResult } as unknown as CampaignOrchestrator;
    const service = new AutonomousExecutionService(selector, orchestrator, undefined, undefined, decisionAudits as never);
    await service.runOnce({ candidates: [{ product, offers: [offer] }], idempotencyNamespace: "stable-namespace" });
    await service.runOnce({ candidates: [{ product, offers: [offer] }], idempotencyNamespace: "stable-namespace" });
    assert.equal(cycleIds.length, 2);
    assert.notEqual(cycleIds[0], cycleIds[1]);
    assert.ok(cycleIds.every((id) => id !== "stable-namespace"));
  });

});
