import type { Affiliate, Campaign, Content, Conversion, Offer, SocialAccount } from "@affiliateos/shared";
import { InMemoryShopeeAffiliateLinkIntakeRepository, InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryCampaignOfferRepository, InMemoryClickRepository, InMemoryCommissionRepository, InMemoryConversionRepository, InMemoryContentProductRepository, InMemoryMarketplaceConnectionRepository, InMemoryMediaAssetRepository, InMemoryProductCatalogRepository, InMemoryPublicationJobRepository, InMemoryPublicationOperationRepository, InMemoryRepository, InMemorySocialAccountRepository, InMemoryTrackingLinkRepository, type RepositorySet, type TransactionManager } from "./repository.js";
import { AffiliateService, CommissionService, ConversionService, OfferService } from "./services.js";
import { MarketplaceProviderRegistry } from "./foundations.js";
import { ShopeeAffiliateLinkIntakeService } from "./shopee-affiliate-link-intake.js";
import { MarketplaceService } from "./marketplace.js";
import { ShopeeConversionSyncService } from "./shopee-conversion-sync.js";
import { ShopeeConversionSyncScheduler } from "./shopee-conversion-sync-scheduler.js";
import { CampaignService, TrackingService } from "./campaigns.js";
import { ContentService, SocialAccountService } from "./content.js";
import { ContentStoryService } from "./content-story.js";
import { InMemoryStoryPublicationConfirmationRepository, StoryPublicationConfirmationService } from "./story-publication-confirmation.js";
import { RepositoryAffiliatePublicationEligibilityValidator } from "./affiliate-publication-eligibility.js";
import { AnalyticsService } from "./analytics.js";
import type { AnalyticsReader } from "./analytics-db.js";
import { ConversionAttributionService, InMemoryConversionAttributionRepository, type ConversionAttributionRepository } from "./attribution.js";
import { InMemoryOAuthStateRepository, InMemorySocialOAuthProviderRegistry, SocialOAuthService, type OAuthStateRepository } from "./oauth.js";
import { CampaignOrchestrator, type CampaignOrchestrationResult } from "./campaign-orchestrator.js";
import { scoreOpportunity } from "./opportunity-scoring.js";
import { DomainError } from "./errors.js";
import { DistributionEngine, type SocialPublisher } from "./distribution-engine.js";
import { SocialPublisherRegistry } from "./social-publisher-registry.js";
import { PublicationJobService } from "./publication-job-service.js";
import { PublisherExecutor } from "./publisher-executor.js";
import { PublisherReadinessService } from "./publisher-readiness.js";
import { PublicationWorker } from "./publication-worker.js";
import { PublicationScheduler } from "./publication-scheduler.js";
import type { SocialCredentialResolver, SocialCredentialStore } from "./social-credentials.js";
import { AutonomousRunService } from "./autonomous-run-service.js";
import { AutonomousExecutionService } from "./autonomous-execution.js";
import { AutonomousOpportunitySelector, type OpportunitySelectionPolicy, type OpportunitySelectionPoliciesByMarketplace } from "./autonomous-opportunity.js";
import { InMemoryAutonomousRunRepository, type AutonomousRunRepository } from "./autonomous-run.js";
import type { PublicationOperationRepository } from "./publication-operation.js";
import { AutonomousCycleService } from "./autonomous-cycle.js";
import { AutonomousMarketplaceCandidateProvider } from "./autonomous-marketplace-candidates.js";
import { PreMediaEligibilityRefreshService } from "./pre-media-eligibility-refresh.js";
import { AutonomousScheduler, safeAutonomousErrorType } from "./autonomous-scheduler.js";
import { AutonomousAnalyticsFeedbackProvider } from "./autonomous-feedback.js";
import { InMemoryAutonomousFeedbackMemoryRepository, type AutonomousFeedbackMemoryRepository } from "./autonomous-feedback-memory.js";
import { ProviderConversionProcessor } from "./provider-conversion-processor.js";
import { ShopeeCommissionReportReconciliationService } from "./shopee-commission-report-reconciliation.js";
import { InMemoryAutonomousCycleLock, type AutonomousCycleLock } from "./autonomous-cycle-lock.js";
import { AutonomousCampaignActionExecutor } from "./autonomous-campaign-action-executor.js";
import { AutonomousOptimizationRunner } from "./autonomous-optimization-runner.js";
import { InMemoryOptimizationStateStore, type OptimizationStateReader, type OptimizationStateWriter } from "./autonomous-optimization.js";
import type { AutonomousDecisionAuditRepository, AutonomousDecisionAuditReader } from "./autonomous-decision-audit.js";
import type { AutonomousActionOutcomeWriter } from "./autonomous-action-outcome.js";
import { AutonomousExplorationEvaluationRunner } from "./autonomous-exploration-evaluation-runner.js";
import { AdaptiveExplorationPolicyProvider, type AdaptiveExplorationPolicy } from "./adaptive-exploration-policy.js";
import type { AutonomousExplorationStateRepository } from "./autonomous-exploration-state.js";
import type { TikTokCreatorInfo, TikTokContentPublisherClient } from "./tiktok-content-publisher.js";
import { MediaUploadService, type MediaUploadPolicy } from "./media-upload-service.js";
import { ProductMediaUploadService } from "./product-media-upload-service.js";
import type { ProductMediaStorageClient, SupabaseStorageClient } from "./supabase-storage.js";
import { ProductMediaDiscoveryRunner } from "./product-media-discovery-runner.js";
import { ProductMediaDiscoveryService } from "./product-media-discovery-service.js";
import { ProductMediaIngestionService, type ProductMediaAssetRepository } from "./product-media-ingestion.js";
import { ProductMediaCandidateImportService } from "./product-media-candidate-import.js";
import type { ProductImageGenerationService } from "./product-image-generation.js";
import type { ProductMediaCandidateRepository } from "./product-media-candidate.js";
import { ExternalProductMediaCandidateService } from "./external-product-media-candidate.js";
import type { PreMediaEligibilityRepository } from "./pre-media-eligibility.js";
import { IllustrativeProductVideoPreviewService } from "./illustrative-product-video-preview.js";
import { IllustrativeProductVideoAssetService } from "./illustrative-product-video-asset.js";
import type { ProductIllustrativeImageGenerationService } from "./product-illustrative-image-generation.js";

export interface Services {
  publicShopCatalog?: RepositorySet["publicShopCatalog"];
  publicShopCatalogFallbackAllowed?: boolean;
  affiliates: AffiliateService; offers: OfferService; conversions: ConversionService; commissions: CommissionService; marketplace: MarketplaceService; shopeeConversionSync: ShopeeConversionSyncService; shopeeConversionSyncScheduler: ShopeeConversionSyncScheduler;
  campaigns: CampaignService; tracking: TrackingService; content: ContentService; contentStory: ContentStoryService; storyPublicationConfirmation: StoryPublicationConfirmationService; createManualInstagramDraft(productId: string, affiliateOfferId: string): Promise<CampaignOrchestrationResult>; autonomousDecisionAudits?: AutonomousDecisionAuditReader; campaignOrchestrator: CampaignOrchestrator; autonomousExecution: AutonomousExecutionService; autonomousRuns: AutonomousRunService; autonomousCycle: AutonomousCycleService; autonomousScheduler: AutonomousScheduler; autonomousOptimization: AutonomousOptimizationRunner; distribution: DistributionEngine; socialAccounts: SocialAccountService; socialOAuth: SocialOAuthService; analytics: AnalyticsService; attribution: ConversionAttributionService;
  productMediaDelivery?: (token: string) => Promise<{ asset: import("./product-media-ingestion.js").ProductMediaAsset; bytes: Uint8Array }>;
  productMediaDeletionCleanup?: () => void;
  productMediaPreviewDelivery?: (token: string) => Promise<{ asset: import("./product-media-ingestion.js").ProductMediaAsset; bytes: Uint8Array }>;
  productMediaAssets?: ProductMediaAssetRepository; productMediaCandidates?: ProductMediaCandidateRepository; externalProductMediaCandidateIntake?: ExternalProductMediaCandidateService; productMediaCandidateImport?: ProductMediaCandidateImportService; productMediaDiscovery?: ProductMediaDiscoveryService; preMediaEligibilityRefresh?: PreMediaEligibilityRefreshService; productMediaPreviewUrl?: (productId: string, assetId: string) => Promise<string | undefined>; publicationJobs: PublicationJobService; shopeeAffiliateLinkIntakes: ShopeeAffiliateLinkIntakeService; mediaUpload?: MediaUploadService; productMediaUpload?: ProductMediaUploadService; productImageGeneration?: ProductImageGenerationService; productIllustrativeImageGeneration?: ProductIllustrativeImageGenerationService; illustrativeVideoPreview?: IllustrativeProductVideoPreviewService; illustrativeVideoAssetGeneration?: IllustrativeProductVideoAssetService; tiktokCreatorInfo: { getCreatorInfo(account: SocialAccount): Promise<TikTokCreatorInfo> }; publicationWorker: PublicationWorker; publicationScheduler: PublicationScheduler; publisherReadiness: PublisherReadinessService; providerConversions: ProviderConversionProcessor; shopeeCommissionReportReconciliation: ShopeeCommissionReportReconciliationService;
}

export function createServices(repositories: RepositorySet, transactionManager: TransactionManager, marketplaceRegistry = new MarketplaceProviderRegistry(), socialOAuthRegistry = new InMemorySocialOAuthProviderRegistry(), oauthStateRepository: OAuthStateRepository = new InMemoryOAuthStateRepository(), analyticsReader?: AnalyticsReader, attributionRepository: ConversionAttributionRepository = new InMemoryConversionAttributionRepository(), socialPublishers: SocialPublisher[] = [], socialCredentialResolver?: SocialCredentialResolver, socialCredentialStore?: SocialCredentialStore, publicationOperationRepository: PublicationOperationRepository = repositories.publicationOperations ?? new InMemoryPublicationOperationRepository(), autonomousRunRepository: AutonomousRunRepository = repositories.autonomousRuns ?? new InMemoryAutonomousRunRepository(), autonomousSchedulerIntervalMs?: number, shopeeConversionSyncSchedulerIntervalMs?: number, shopeeConversionSyncLookbackHours?: number, autonomousFeedbackMemoryRepository: AutonomousFeedbackMemoryRepository = new InMemoryAutonomousFeedbackMemoryRepository(), autonomousCycleLock?: AutonomousCycleLock, optimizationStateReader?: OptimizationStateReader, optimizationStateWriter?: OptimizationStateWriter, autonomousSelectionPolicy: OpportunitySelectionPolicy = {}, autonomousMarketplacePolicies: OpportunitySelectionPoliciesByMarketplace = {}, autonomousDecisionAuditRepository?: AutonomousDecisionAuditRepository, autonomousActionOutcomeWriter?: AutonomousActionOutcomeWriter, autonomousOptimizationPolicy: import("./optimization-engine.js").OptimizationPolicy = {}, explorationEvaluationPolicy: import("./exploration-evaluator.js").ExplorationEvaluationPolicy = {}, adaptiveExplorationPolicy: AdaptiveExplorationPolicy = {}, autonomousExplorationStateRepository?: AutonomousExplorationStateRepository, tiktokCreatorInfoClient?: TikTokContentPublisherClient, mediaStorage?: SupabaseStorageClient, mediaUploadPolicy: MediaUploadPolicy = { maxImageBytes: 10 * 1024 * 1024, maxVideoBytes: 45 * 1024 * 1024 }, autonomousPublicationEnabled = false, productMediaCatalogSearchOptions: import("./product-media-catalog-search.js").ProductMediaCatalogSearchOptions = {}, preMediaEligibilityRepository?: PreMediaEligibilityRepository, productMediaStorage?: ProductMediaStorageClient, productMediaDeliveryUrl?: (asset: import("./product-media-ingestion.js").ProductMediaAsset, context: { contentId: string; reservationId: string }) => Promise<string>, shopeePublicPageDiscoveryEnabled = false, shopeeScrapedMediaAutoPublishEnabled = false, publicShopUrl?: string): Services {
  if (Boolean(optimizationStateReader) !== Boolean(optimizationStateWriter)) {
    throw new Error("Optimization state reader and writer must be supplied together.");
  }
  const shopeeAffiliateLinkIntakes = new ShopeeAffiliateLinkIntakeService(repositories.shopeeAffiliateLinkIntakes ?? new InMemoryShopeeAffiliateLinkIntakeRepository());
  const conversions = new ConversionService(repositories.conversions, repositories.commissions, repositories.affiliates, repositories.offers, repositories.affiliateOffers, transactionManager);
  const campaigns = new CampaignService(repositories.campaigns, repositories.campaignOffers, repositories.affiliateOffers);
  const tracking = new TrackingService(repositories.trackingLinks, repositories.clicks, repositories.campaigns, repositories.affiliateOffers, repositories.campaignOffers);
  const content = new ContentService(repositories.contents, repositories.campaigns, repositories.products, repositories.mediaAssets, repositories.productMediaAssets);
  const mediaUpload = mediaStorage ? new MediaUploadService(content, repositories.mediaAssets, mediaStorage, mediaUploadPolicy) : undefined;
  const productMediaStorageClient = productMediaStorage ?? mediaStorage;
  const productMediaUpload = productMediaStorageClient && repositories.productMediaAssets
    ? new ProductMediaUploadService(repositories.products, repositories.productMediaAssets, productMediaStorageClient, mediaUploadPolicy)
    : undefined;
  const contentStory = new ContentStoryService(repositories.contents, repositories.products, repositories.affiliateOffers, repositories.contentProducts, repositories.trackingLinks, repositories.mediaAssets);
  const storyPublicationConfirmation = new StoryPublicationConfirmationService(repositories.contents, repositories.storyPublicationConfirmations ?? new InMemoryStoryPublicationConfirmationRepository());
  const publicationJobs = new PublicationJobService(repositories.publicationJobs);
  const publisherRegistry = new SocialPublisherRegistry(socialPublishers);
  const publishers = publisherRegistry.list();
  const affiliatePublicationEligibility = new RepositoryAffiliatePublicationEligibilityValidator(repositories.products, repositories.affiliateOffers, repositories.campaignOffers, repositories.trackingLinks);
  const executor = new PublisherExecutor(content, repositories.socialAccounts, publishers, socialCredentialResolver, repositories.mediaAssets, affiliatePublicationEligibility, mediaStorage, repositories.contentProducts, repositories.productMediaAssets, repositories.publicationDispatchReservations, productMediaDeliveryUrl, shopeeScrapedMediaAutoPublishEnabled);
  const publisherReadiness = new PublisherReadinessService(publishers, Boolean(socialCredentialResolver), repositories.socialAccounts, socialCredentialResolver);
  const publicationWorker = new PublicationWorker(repositories.publicationJobs, publicationJobs, executor, content, publicationOperationRepository, repositories.publicationDispatchReservations);
  const publicationScheduler = new PublicationScheduler(publicationWorker);
  const distribution = new DistributionEngine(content, repositories.socialAccounts, publishers, publicationJobs, () => { void publicationScheduler.trigger(); });
  const autonomousRuns = new AutonomousRunService(autonomousRunRepository);
  const analytics = new AnalyticsService(repositories.campaigns, repositories.trackingLinks, repositories.clicks, repositories.contents, analyticsReader, repositories.conversions, repositories.commissions, attributionRepository);
  const feedback = new AutonomousAnalyticsFeedbackProvider(analytics, autonomousFeedbackMemoryRepository);
  const campaignOrchestrator = new CampaignOrchestrator(campaigns, tracking, content, undefined, distribution, autonomousRuns, repositories.mediaAssets, contentStory, repositories.productMediaAssets, shopeeScrapedMediaAutoPublishEnabled, publicShopUrl);
  const marketplace = new MarketplaceService(marketplaceRegistry, repositories.marketplaceConnections, repositories.products, repositories.affiliateAccounts, repositories.affiliates, repositories.affiliateOffers, repositories.offers, transactionManager);
  const attribution = new ConversionAttributionService(repositories.conversions, repositories.trackingLinks, attributionRepository);
  const providerConversions = new ProviderConversionProcessor(conversions, {
    async resolveAffiliate(reference) { return (await repositories.affiliates.findById(reference))?.id; },
    async resolveOffer(reference: string) { return (await repositories.offers.findById(reference))?.id; },
    async resolveTracking(accountScope: string, reference: string) {
      const link = await repositories.trackingLinks.findByCode(reference);
      if (!link) return undefined;
      const account = await repositories.affiliateAccounts.findById(accountScope);
      const affiliateOffer = await repositories.affiliateOffers.findById(link.affiliateOfferId);
      if (!account?.affiliateId || !affiliateOffer || affiliateOffer.affiliateAccountId !== account.id || !affiliateOffer.conversionOfferId) return undefined;
      const conversionOffer = await repositories.offers.findById(affiliateOffer.conversionOfferId);
      if (!conversionOffer || conversionOffer.status !== "active") return undefined;
      return { affiliateId: account.affiliateId, offerId: conversionOffer.id, affiliateOfferId: affiliateOffer.id, trackingLinkId: link.id };
    }
  }, {
    async attribute(conversionId, trackingLinkId) {
      await attribution.create(conversionId, { trackingLinkId }, { allowInactiveTrackingLink: true });
    }
  });
  const shopeeConversionSync = new ShopeeConversionSyncService(marketplace, conversions, providerConversions);
  const shopeeCommissionReportReconciliation = new ShopeeCommissionReportReconciliationService(marketplace, providerConversions);
  const shopeeConversionSyncScheduler = new ShopeeConversionSyncScheduler(marketplace, shopeeConversionSync, autonomousCycleLock ?? new InMemoryAutonomousCycleLock(), { intervalMs: shopeeConversionSyncSchedulerIntervalMs, lookbackHours: shopeeConversionSyncLookbackHours });
  const candidateProvider = new AutonomousMarketplaceCandidateProvider(marketplace);
  const externalProductMediaCandidateIntake = repositories.productMediaCandidates
    ? new ExternalProductMediaCandidateService(repositories.products, repositories.productMediaCandidates)
    : undefined;
  const productMediaDiscovery = productMediaStorageClient && repositories.productMediaAssets
    ? new ProductMediaDiscoveryRunner(productMediaStorageClient, repositories.productMediaAssets, { maxImageBytes: mediaUploadPolicy.maxImageBytes, maxVideoBytes: mediaUploadPolicy.maxVideoBytes, shopeePublicPageDiscoveryEnabled, shopeeScrapedMediaAutoPublishEnabled }, undefined, repositories.productMediaCandidates, productMediaCatalogSearchOptions, repositories.productMediaDiscoveryAttempts, undefined, externalProductMediaCandidateIntake, repositories.productMediaProviderCooldowns)
    : undefined;
  const illustrativeVideoPreview = preMediaEligibilityRepository
    ? new IllustrativeProductVideoPreviewService(repositories.products, repositories.affiliateOffers, preMediaEligibilityRepository)
    : undefined;
  const illustrativeVideoAssetGeneration = illustrativeVideoPreview && productMediaStorageClient && repositories.productMediaAssets
    ? new IllustrativeProductVideoAssetService(illustrativeVideoPreview, productMediaStorageClient, repositories.productMediaAssets)
    : undefined;
  const productMediaDiscoveryService = productMediaDiscovery && preMediaEligibilityRepository
    ? new ProductMediaDiscoveryService({
        runner: productMediaDiscovery,
        preMediaEligibility: preMediaEligibilityRepository,
        findProductById: (productId) => repositories.products.findById(productId),
        findAffiliateOfferById: (offerId) => repositories.affiliateOffers.findById(offerId)
      })
    : undefined;
  const productMediaCandidateImport = productMediaStorageClient && repositories.productMediaAssets && repositories.productMediaCandidates?.findById && autonomousDecisionAuditRepository
    ? new ProductMediaCandidateImportService({
        candidates: repositories.productMediaCandidates,
        assets: repositories.productMediaAssets,
        ingestion: new ProductMediaIngestionService(productMediaStorageClient, repositories.productMediaAssets, mediaUploadPolicy),
        audits: autonomousDecisionAuditRepository,
        ...(preMediaEligibilityRepository ? { preMediaEligibility: preMediaEligibilityRepository } : {}),
        findProductById: (productId) => repositories.products.findById(productId),
        findAffiliateOfferById: (offerId) => repositories.affiliateOffers.findById(offerId)
      })
    : undefined;
  const defaultOptimizationState = new InMemoryOptimizationStateStore();
  const stateReader = optimizationStateReader ?? defaultOptimizationState;
  const stateWriter = optimizationStateWriter ?? defaultOptimizationState;
  const autonomousOptimization = new AutonomousOptimizationRunner(analytics, stateReader, stateWriter, new AutonomousCampaignActionExecutor(campaigns, content, distribution, autonomousActionOutcomeWriter), autonomousActionOutcomeWriter, autonomousOptimizationPolicy, 24 * 60 * 60_000, feedback);
  const explorationEvaluation = autonomousDecisionAuditRepository ? new AutonomousExplorationEvaluationRunner(autonomousDecisionAuditRepository, autonomousDecisionAuditRepository, explorationEvaluationPolicy) : undefined;
  const adaptiveExploration = autonomousDecisionAuditRepository ? new AdaptiveExplorationPolicyProvider(autonomousDecisionAuditRepository, adaptiveExplorationPolicy, autonomousExplorationStateRepository) : undefined;
  const autonomousExecution = new AutonomousExecutionService(new AutonomousOpportunitySelector(), campaignOrchestrator, feedback, autonomousRuns, autonomousDecisionAuditRepository, adaptiveExploration);
  const autonomousCycle = new AutonomousCycleService(candidateProvider, autonomousExecution, autonomousCycleLock, "affiliateos:autonomous-cycle", autonomousOptimization, explorationEvaluation, productMediaDiscovery, preMediaEligibilityRepository);
  const preMediaEligibilityRefresh = preMediaEligibilityRepository
    ? new PreMediaEligibilityRefreshService(candidateProvider, autonomousExecution, preMediaEligibilityRepository, autonomousSelectionPolicy, autonomousMarketplacePolicies)
    : undefined;
  const autonomousScheduler = new AutonomousScheduler(
    autonomousCycle,
    { policy: autonomousSelectionPolicy, policiesByMarketplace: autonomousMarketplacePolicies, publicationEnabled: autonomousPublicationEnabled },
    {
      intervalMs: autonomousSchedulerIntervalMs,
      onResult: (result) => {
        console.info(JSON.stringify({
          event: "autonomous_cycle_completed",
          startedAt: result.startedAt,
          completedAt: result.completedAt,
          candidateCount: result.candidateCount,
          selectedCount: result.execution.selected.length,
          rejectedCount: result.execution.rejected.length,
          completedCount: result.execution.outcomes.filter((outcome) => outcome.status === "completed").length,
          failedCount: result.execution.outcomes.filter((outcome) => outcome.status === "failed").length,
          publicationEnabled: autonomousPublicationEnabled
        }));
      },
      onError: (error) => {
        // Database exceptions may contain SQL, bound values, or provider response details.
        console.error(JSON.stringify({
          event: "autonomous_cycle_failed",
          errorType: safeAutonomousErrorType(error)
        }));
      }
    }
  );
  const createManualInstagramDraft = async (productId: string, affiliateOfferId: string): Promise<CampaignOrchestrationResult> => {
    const product = await repositories.products.findById(productId);
    if (!product) throw new DomainError("PRODUCT_NOT_FOUND", "The selected product does not exist.", 404);
    const offer = await repositories.affiliateOffers.findById(affiliateOfferId);
    if (!offer) throw new DomainError("AFFILIATE_OFFER_NOT_FOUND", "The selected affiliate offer does not exist.", 404);
    if (offer.productId !== product.id) throw new DomainError("AFFILIATE_OFFER_PRODUCT_MISMATCH", "The affiliate offer does not belong to the selected product.", 409);
    const opportunity = scoreOpportunity({ product, offers: [offer] });
    if (opportunity.offerId !== offer.id) throw new DomainError("AFFILIATE_OFFER_NOT_EXECUTABLE", "The selected offer is not currently eligible for campaign execution.", 409);
    return campaignOrchestrator.execute({
      opportunity,
      offer,
      product,
      platforms: ["instagram"],
      campaignName: `Manual Instagram draft: ${product.name}`,
      objective: "Create one reviewed Instagram affiliate draft for the selected product.",
      idempotencyKey: `manual-draft:${product.id}:${offer.id}:instagram`,
      manualDraft: true
    });
  };
  return {
    publicShopCatalog: repositories.publicShopCatalog,
    createManualInstagramDraft,
    affiliates: new AffiliateService(repositories.affiliates), offers: new OfferService(repositories.offers), conversions, commissions: new CommissionService(repositories.commissions), marketplace, campaigns, tracking, content, campaignOrchestrator, autonomousExecution, autonomousRuns, autonomousCycle, autonomousScheduler, autonomousOptimization, distribution,
    shopeeConversionSync, shopeeConversionSyncScheduler, shopeeCommissionReportReconciliation, autonomousDecisionAudits: autonomousDecisionAuditRepository,
    contentStory, storyPublicationConfirmation, productMediaAssets: repositories.productMediaAssets, ...(illustrativeVideoPreview ? { illustrativeVideoPreview } : {}), ...(illustrativeVideoAssetGeneration ? { illustrativeVideoAssetGeneration } : {}), productMediaCandidates: repositories.productMediaCandidates, ...(externalProductMediaCandidateIntake ? { externalProductMediaCandidateIntake } : {}), ...(productMediaDiscoveryService ? { productMediaDiscovery: productMediaDiscoveryService } : {}), ...(preMediaEligibilityRefresh ? { preMediaEligibilityRefresh } : {}), ...(productMediaCandidateImport ? { productMediaCandidateImport } : {}), ...(mediaStorage && repositories.productMediaAssets ? { productMediaPreviewUrl: async (productId: string, assetId: string) => { const asset = (await repositories.productMediaAssets!.listByProduct(productId)).find((item) => item.id === assetId); if (!asset || asset.bucket !== mediaStorage.bucketName || !asset.objectKey.startsWith(`products/${productId}/`)) return undefined; return mediaStorage.createSignedUrl(asset.objectKey, 300); } } : {}), shopeeAffiliateLinkIntakes, ...(mediaUpload ? { mediaUpload } : {}), ...(productMediaUpload ? { productMediaUpload } : {}), socialAccounts: new SocialAccountService(repositories.socialAccounts), socialOAuth: new SocialOAuthService(socialOAuthRegistry, repositories.socialAccounts, oauthStateRepository, undefined, socialCredentialStore), analytics, attribution, publicationJobs, tiktokCreatorInfo: tiktokCreatorInfoClient ?? { getCreatorInfo: async () => { throw new Error("TikTok creator info is not configured."); } }, publicationWorker, publicationScheduler, publisherReadiness, providerConversions
  };
}

export function createInMemoryServices(): Services {
  const repositories: RepositorySet = {
    affiliates: new InMemoryRepository<Affiliate>(), offers: new InMemoryRepository<Offer>(), conversions: new InMemoryConversionRepository(), commissions: new InMemoryCommissionRepository(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository(), campaigns: new InMemoryRepository<Campaign>(), campaignOffers: new InMemoryCampaignOfferRepository(), trackingLinks: new InMemoryTrackingLinkRepository(), clicks: new InMemoryClickRepository(), contents: new InMemoryRepository<Content>(), storyPublicationConfirmations: new InMemoryStoryPublicationConfirmationRepository(), contentProducts: new InMemoryContentProductRepository(), mediaAssets: new InMemoryMediaAssetRepository(), socialAccounts: new InMemorySocialAccountRepository(), publicationJobs: new InMemoryPublicationJobRepository(), publicationOperations: new InMemoryPublicationOperationRepository(), autonomousRuns: new InMemoryAutonomousRunRepository()
  };
  const transactionManager: TransactionManager = { run: (work) => work({ conversions: repositories.conversions, commissions: repositories.commissions }) };
  const services = createServices(repositories, transactionManager);
  services.publicShopCatalogFallbackAllowed = true;
  return services;
}

