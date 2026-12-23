import { readBoundedJsonResponse } from "./bounded-json-response.js";
/**
 * Openverse catalog search adapter and conservative product-identity matcher.
 *
 * Search results are discovery leads only. This module never downloads media,
 * grants usage rights, or marks assets publishable. A human rights review and
 * persisted evidence are still required by product-media-publication-rights.
 */
import { isIP } from "node:net";
export interface ProductMediaSearchIdentity {
  name: string;
  category?: string | null;
  brand?: string | null;
  model?: string | null;
  sku?: string | null;
  variant?: string | null;
}

export interface ProductMediaCatalogCandidate {
  provider: "openverse" | "wikimedia_commons";
  /** Exact provider query used to discover this candidate, when available. */
  searchQuery?: string;
  title: string;
  mediaKind: "image" | "video";
  imageUrl: string | null;
  videoUrl: string | null;
  landingPageUrl: string;
  creator: string | null;
  creatorUrl: string | null;
  license: string | null;
  licenseVersion: string | null;
  licenseUrl: string | null;
  sourcePublisher: string | null;
  identityScore: number;
  identityStatus: "strong_match" | "review_required" | "rejected";
  identityReasons: string[];
  rightsStatus: "unverified";
}

export interface ProductMediaCatalogSearchOptions {
  fetchImpl?: typeof fetch;
  endpoint?: string;
  timeoutMs?: number;
  maxResults?: number;
  clientId?: string;
  clientSecret?: string;
  /** Optional Brave Image Search credentials; called only after catalog providers return no candidates. */
  braveApiKey?: string;
  braveEndpoint?: string;
}

const normalize = (value: string): string => value
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .trim()
  .replace(/\s+/g, " ");

const terms = (value: string): Set<string> => new Set(
  normalize(value).split(" ").filter((part) => part.length >= 2)
);

const hasExactIdentifier = (candidate: string, identifier: string): boolean => {
  const normalizedCandidate = normalize(candidate);
  const normalizedIdentifier = normalize(identifier);
  if (!normalizedIdentifier) return false;
  return ` ${normalizedCandidate} `.includes(` ${normalizedIdentifier} `);
};

const isLipstickStorageAccessoryTitleMatch = (productName: string, candidateTitle: string): boolean => {
  const expected = terms(productName);
  const candidate = terms(candidateTitle);
  const hasExpectedProduct = expected.has("lipstick") && (expected.has("rak") || expected.has("rack"));
  const hasCandidateProduct = candidate.has("lipstick");
  const hasStorageForm = ["holder", "organizer", "organiser", "stand", "rack", "display"].some((token) => candidate.has(token));
  const isLipstickItem = ["tube", "bottle", "product", "cosmetic"].some((token) => candidate.has(token));
  const isHistoricalCompact = ["vintage", "antique", "compact", "mirror", "jewelry", "jewellery", "collectible"].some((token) => candidate.has(token));
  return hasExpectedProduct && hasCandidateProduct && hasStorageForm && !isLipstickItem && !isHistoricalCompact;
};

const isStorageRackSynonymTitleMatch = (productName: string, candidateTitle: string): boolean => {
  const expectsStorageRack =
    /\b(?:rak\s+(?:susun|penyimpanan)|storage\s+rack|troli\s+plastik)\b|\b(?:organizer|organiser)\b.{0,40}\b(?:rak|rack|shelf|storage|troli)\b|\b(?:rak|rack|shelf|storage|troli)\b.{0,40}\b(?:organizer|organiser)\b/i.test(productName);
  const hasStorageForm =
    /\b(?:storage\s+rack|storage\s+shelf|shelving\s+unit|storage\s+trolley|plastic\s+trolley|rolling\s+cart|rolling\s+storage\s+cart|utility\s+cart|drawer\s+trolley|rolling\s+shelf|4[- ]tier\s+(?:rolling\s+)?(?:storage\s+)?rack)\b/i.test(candidateTitle);
  return expectsStorageRack && hasStorageForm;
};

const overlap = (expected: Set<string>, actual: Set<string>): number => {
  if (expected.size === 0) return 0;
  let matched = 0;
  for (const token of expected) if (actual.has(token)) matched++;
  return matched / expected.size;
};

/** Builds a bounded, descriptive query without embedding marketplace URLs. */
export const buildProductMediaSearchQuery = (identity: ProductMediaSearchIdentity): string => {
  const parts = [identity.brand, identity.name, identity.model, identity.sku, identity.variant, identity.category]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0);
  return [...new Set(parts.map((part) => part.trim()))].join(" ").slice(0, 200);
};

/**
 * Model/SKU mismatches are hard rejects. A strong result needs a model/SKU
 * identifier match or a high title overlap with a matching brand. Similarity
 * alone is never treated as proof that two product variants are identical.
 */
export const evaluateProductMediaIdentity = (
  identity: ProductMediaSearchIdentity,
  candidateTitle: string
): { score: number; status: ProductMediaCatalogCandidate["identityStatus"]; reasons: string[] } => {
  const actualTokens = terms(candidateTitle);
  const productNameTokens = terms(identity.name);
  for (const token of terms(identity.brand ?? "")) productNameTokens.delete(token);

  // Long marketplace titles contain repeated SEO terms, packaging claims and
  // seller wording. Score the product's meaningful name/category tokens rather
  // than requiring every word in the Shopee title to appear in a catalog title.
  const genericTokens = new Set([
    "original", "official", "new", "best", "sale", "promo", "free", "ongkir",
    "murah", "termurah", "ready", "stock", "shop", "store", "toko", "premium",
    "quality", "set", "pcs", "piece", "unit", "for", "with", "the", "and",
    "by", "of", "in", "on", "a", "an"
  ]);
  const expectedTokens = new Set([
    ...productNameTokens,
    ...terms(identity.category ?? "")
  ]);
  for (const token of genericTokens) expectedTokens.delete(token);
  const reasons: string[] = ["Merek tidak digunakan sebagai syarat kecocokan produk."];

  const identifierValues = [
    ...(identity.model?.trim() ? [{ label: "Model", value: identity.model.trim() }] : []),
    ...(identity.sku?.trim() ? [{ label: "SKU", value: identity.sku.trim() }] : [])
  ];
  const matchedIdentifiers = identifierValues.filter((item) => hasExactIdentifier(candidateTitle, item.value));
  const missingIdentifiers = identifierValues.filter((item) => !hasExactIdentifier(candidateTitle, item.value));

  // A catalog title that omits a model/SKU is incomplete evidence, not proof
  // of a different product. Reject only a clearly conflicting identifier from
  // the same identifier family (e.g. WH1000XM4 vs WH1000XM5).
  const compact = (value: string): string => normalize(value).replace(/\s+/g, "");
  const identifierConflict = missingIdentifiers.find((expected) => {
    const expectedCode = compact(expected.value);
    const normalizedCandidate = normalize(candidateTitle).replace(/\s+/g, "");
    // Explicitly different SKU in the same family is a hard conflict.
    // An omitted SKU/model remains incomplete evidence, not a rejection.
    if (expected.label === "SKU") {
      const skuFamily = expected.value.match(/^([a-z]+)[-_]/i)?.[1]?.toLowerCase();
      if (skuFamily && normalizedCandidate.includes(skuFamily)) return true;
    }
    if (expectedCode.length < 6) return false;
    const candidateCodes = candidateTitle.match(/[a-z0-9][a-z0-9-]{4,}[0-9][a-z0-9-]*/gi) ?? [];
    return candidateCodes.some((candidateCode) => {
      const actualCode = compact(candidateCode);
      let common = 0;
      while (common < Math.min(expectedCode.length, actualCode.length) &&
        expectedCode[common] === actualCode[common]) common++;
      return common >= 6 && actualCode !== expectedCode;
    });
  });
  if (identifierConflict) {
    return {
      score: 0,
      status: "rejected",
      reasons: [`${identifierConflict.label} menunjukkan kode berbeda dari identitas produk.`]
    };
  }

  for (const item of matchedIdentifiers) reasons.push(`${item.label} cocok secara tekstual.`);
  for (const item of missingIdentifiers) reasons.push(`${item.label} tidak tercantum pada judul kandidat; belum dapat dipastikan, bukan otomatis dianggap berbeda.`);

  const variant = identity.variant?.trim();
  const variantMatches = Boolean(variant && hasExactIdentifier(candidateTitle, variant));
  if (variantMatches) reasons.push("Varian cocok secara tekstual.");
  else if (variant) reasons.push("Varian tidak tercantum pada judul kandidat; perlu pemeriksaan visual/manual.");

  const titleScore = overlap(expectedTokens, actualTokens);
  const productNameScore = overlap(productNameTokens, actualTokens);
  if (titleScore > 0) reasons.push(`Kemiripan token produk/kategori: ${Math.round(titleScore * 100)}%.`);
  if (productNameTokens.size > 0) reasons.push(`Kemiripan nama produk: ${Math.round(productNameScore * 100)}% (tanpa syarat merek).`);

  const identifierCoverage = identifierValues.length === 0 ? 0 :
    matchedIdentifiers.length / identifierValues.length;
  const score = Math.round(Math.min(100,
    titleScore * 75 + identifierCoverage * 15 + (variantMatches ? 10 : 0)
  ));

  // A structured SKU on a short/generic Shopee product name is a key
  // discriminator. If the catalog omits that SKU and the title only offers a
  // loose semantic synonym, do not queue it as the same product.
  if (identity.sku?.trim() &&
      missingIdentifiers.some((item) => item.label === "SKU") &&
      matchedIdentifiers.length === 0 &&
      productNameScore < 0.7) {
    return {
      score: 0,
      status: "rejected",
      reasons: [...reasons, "SKU terstruktur belum cocok dan judul hanya memiliki kemiripan sinonim yang terlalu umum."]
    };
  }

  // Matching a model/variant is not enough when the title describes an
  // accessory (for example a carrying case) rather than the product itself.
  if (matchedIdentifiers.length > 0 && productNameTokens.size > 0 && productNameScore < 0.7) {
    return {
      score,
      status: "review_required",
      reasons: [...reasons, "Model/SKU cocok, tetapi nama produk belum cukup cocok; kandidat mungkin aksesori atau produk terkait."]
    };
  }

  // Strong match remains intentionally demanding. Missing model/SKU or variant
  // data keeps a candidate reviewable, never auto-verified.
  if (identifierValues.length > 0 &&
      matchedIdentifiers.length === identifierValues.length &&
      (!variant || variantMatches) &&
      titleScore >= 0.75) {
    return { score: Math.max(score, 90), status: "strong_match", reasons };
  }

  if (terms(identity.name).has("lipstick") &&
      (terms(identity.name).has("rak") || terms(identity.name).has("rack")) &&
      terms(candidateTitle).has("lipstick") &&
      !isLipstickStorageAccessoryTitleMatch(identity.name, candidateTitle)) {
    return { score: 0, status: "rejected", reasons: [...reasons, "Judul menunjukkan produk lipstick atau holder yang tidak mengidentifikasi rak lipstick."] };
  }

  if (isLipstickStorageAccessoryTitleMatch(identity.name, candidateTitle)) {
    return {
      score: Math.max(score, 55),
      status: "review_required",
      reasons: [...reasons, "Istilah rak/holder/organizer sesuai kategori; identitas fisik tetap wajib diperiksa manusia."]
    };
  }
  if (isStorageRackSynonymTitleMatch(identity.name, candidateTitle)) {
    return {
      score: Math.max(score, 55),
      status: "review_required",
      reasons: [...reasons, "Bentuk rak/troli sesuai kategori; model, dimensi, jumlah susun, material, dan varian wajib diperiksa manusia."]
    };
  }

  // A 50%+ semantic/title match is enough to enter the manual review queue.
  // This score is textual relevance, not computer-vision similarity.
  if (titleScore >= 0.5 && expectedTokens.size >= 2) {
    return {
      score: Math.max(score, Math.round(titleScore * 100)),
      status: "review_required",
      reasons: [...reasons, "Kecocokan nama/kategori cukup untuk antrean review; cocokkan bentuk, fungsi, material, warna, ukuran, dan varian harus dibandingkan secara visual."]
    };
  }
  return {
    score,
    status: "rejected",
    reasons: [...reasons, "Kemiripan nama/kategori belum mencapai ambang 50% untuk antrean review."]
  };
};

const RESERVED_HOST_SUFFIXES = [
  ".localhost", ".local", ".internal", ".invalid", ".lan", ".home.arpa", ".test", ".example"
] as const;

const safeHttps = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const rawHostname = url.hostname.toLowerCase();
    const hostname = rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
    const normalizedHostname = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
    const reservedHostname = normalizedHostname === "localhost" || normalizedHostname === "home.arpa" ||
      RESERVED_HOST_SUFFIXES.some((suffix) => normalizedHostname.endsWith(suffix));
    const hasControlCharacters = [...url.href].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    });
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !normalizedHostname.includes(".") ||
      isIP(normalizedHostname) !== 0 ||
      reservedHostname ||
      hasControlCharacters
    ) return null;
    return url.toString();
  } catch {
    return null;
  }
};

interface OpenverseImage {
  title?: unknown;
  url?: unknown;
  foreign_landing_url?: unknown;
  creator?: unknown;
  creator_url?: unknown;
  license?: unknown;
  license_version?: unknown;
  license_url?: unknown;
  source?: unknown;
}

interface OpenverseResponse {
  results?: OpenverseImage[];
}

interface OpenverseTokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
}

const openverseTokenCache = new Map<string, { accessToken: string; expiresAt: number }>();
export type OpenverseFailureEndpoint = "token" | "search";
export type OpenverseFailureResponseKind =
  | "cloudflare_html_challenge"
  | "html_error"
  | "json_error"
  | "unknown";

export interface OpenverseHttpFailureDetails {
  endpoint: OpenverseFailureEndpoint;
  status: number;
  contentType: string | null;
  server: string | null;
  cloudflareRayPresent: boolean;
  cloudflareRayId: string | null;
  responseKind: OpenverseFailureResponseKind;
}

export class OpenverseHttpError extends Error {
  constructor(readonly details: OpenverseHttpFailureDetails) {
    super(`Openverse ${details.endpoint} endpoint returned HTTP ${details.status} (${details.responseKind}).`);
    this.name = "OpenverseHttpError";
  }
}

const classifyOpenverseHttpFailure = (
  endpoint: OpenverseFailureEndpoint,
  response: Response
): OpenverseHttpFailureDetails => {
  const contentType = response.headers.get("content-type");
  const server = response.headers.get("server");
  const cloudflareRayId = response.headers.get("cf-ray")?.slice(0, 100) ?? null;
  const cloudflareRayPresent = cloudflareRayId !== null;
  const isHtml = Boolean(contentType && /text\/html|application\/xhtml\+xml/i.test(contentType));
  const responseKind: OpenverseFailureResponseKind = isHtml && (
    cloudflareRayPresent || (server ?? "").toLowerCase().includes("cloudflare")
  )
    ? "cloudflare_html_challenge"
    : isHtml
      ? "html_error"
      : (contentType ?? "").toLowerCase().includes("json")
        ? "json_error"
        : "unknown";
  return {
    endpoint,
    status: response.status,
    contentType: contentType?.slice(0, 120) ?? null,
    server: server?.slice(0, 80) ?? null,
    cloudflareRayPresent,
    cloudflareRayId,
    responseKind
  };
};

export const getOpenverseHttpFailureDetails = (
  error: unknown
): OpenverseHttpFailureDetails | null => error instanceof OpenverseHttpError ? error.details : null;


const requestOpenverseAccessToken = async (
  clientId: string,
  clientSecret: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<string> => {
  const cached = openverseTokenCache.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret
    });
    const response = await fetchImpl("https://api.openverse.org/v1/auth_tokens/token/", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: controller.signal
    });
    if (!response.ok) throw new OpenverseHttpError(classifyOpenverseHttpFailure("token", response));
    const payload = await readBoundedJsonResponse<OpenverseTokenResponse>(response, 64 * 1024);
    if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
      throw new Error("Openverse authentication response did not contain an access token.");
    }
    const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Math.max(0, payload.expires_in)
      : 3600;
    const expiresAt = Date.now() + Math.max(0, expiresIn * 1000 - 60_000);
    openverseTokenCache.set(clientId, { accessToken: payload.access_token, expiresAt });
    return payload.access_token;
  } finally {
    clearTimeout(timeout);
  }
};


// Share an in-flight token request across products in the same discovery batch.
// The resolved-token cache above handles later calls; this map prevents concurrent
// misses from issuing duplicate client-credentials requests.
const openverseTokenRequests = new WeakMap<typeof fetch, Map<string, Promise<string>>>();

const getOpenverseAccessToken = (
  clientId: string,
  clientSecret: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<string> => {
  let requests = openverseTokenRequests.get(fetchImpl);
  if (!requests) {
    requests = new Map<string, Promise<string>>();
    openverseTokenRequests.set(fetchImpl, requests);
  }

  const pending = requests.get(clientId);
  if (pending) return pending;

  const request = requestOpenverseAccessToken(clientId, clientSecret, fetchImpl, timeoutMs);
  requests.set(clientId, request);
  void request.finally(() => {
    if (requests?.get(clientId) === request) requests.delete(clientId);
  }).catch(() => undefined);
  return request;
};

/**
 * Searches Openverse's documented public API for commercially usable,
 * modification-permitting license families. Rights remain unverified because
 * catalog metadata is not a substitute for checking the originating license.
 */
export async function searchOpenverseProductMedia(
  identity: ProductMediaSearchIdentity,
  options: ProductMediaCatalogSearchOptions = {}
): Promise<ProductMediaCatalogCandidate[]> {
  const query = buildProductMediaSearchQuery(identity);
  if (!query) return [];
  const maxResults = options.maxResults ?? 20;
  if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 20) {
    throw new Error("maxResults must be an integer between 1 and 20.");
  }

  if (Boolean(options.clientId) !== Boolean(options.clientSecret)) {
    throw new Error("Openverse client ID and client secret must be configured together.");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let accessToken: string | undefined;
  if (options.clientId && options.clientSecret) {
    try {
      accessToken = await getOpenverseAccessToken(
        options.clientId,
        options.clientSecret,
        fetchImpl,
        options.timeoutMs ?? 8_000
      );
    } catch (error) {
      const details = getOpenverseHttpFailureDetails(error);
      // Openverse explicitly supports anonymous search. If its token endpoint is
      // blocked by a Cloudflare HTML challenge, make one bounded anonymous search
      // attempt rather than failing before the public endpoint is reached.
      // Do not mask invalid credentials or other token failures.
      if (
        details?.endpoint !== "token" ||
        details.status !== 403 ||
        details.responseKind !== "cloudflare_html_challenge"
      ) throw error;
    }
  }
  const endpoint = new URL(options.endpoint ?? "https://api.openverse.org/v1/images/");
  if (endpoint.protocol !== "https:" || endpoint.hostname !== "api.openverse.org") {
    throw new Error("Openverse endpoint must use the official api.openverse.org HTTPS host.");
  }
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("page_size", String(maxResults));
  endpoint.searchParams.set("page", "1");
  endpoint.searchParams.set("filter_dead", "true");
  endpoint.searchParams.set("license", "cc0,pdm,by,by-sa");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {})
      },
      signal: controller.signal
    });
    if (!response.ok) throw new OpenverseHttpError(classifyOpenverseHttpFailure("search", response));
    const payload = await readBoundedJsonResponse<OpenverseResponse>(response, 1_000_000);
    if (!Array.isArray(payload.results)) return [];

    return payload.results.slice(0, maxResults).flatMap((item) => {
      const title = typeof item.title === "string" ? item.title.trim().slice(0, 1000) : "";
      const imageUrl = safeHttps(item.url);
      const landingPageUrl = safeHttps(item.foreign_landing_url);
      const license = typeof item.license === "string" ? item.license.toLowerCase() : null;
      // Re-check the license allow-list locally; never trust a provider filter alone.
      if (!title || !imageUrl || !landingPageUrl || !license || !["cc0", "pdm", "by", "by-sa"].includes(license)) return [];
      const identityMatch = evaluateProductMediaIdentity(identity, title);
      if (identityMatch.status === "rejected") return [];
      return [{
        provider: "openverse" as const,
        searchQuery: query,
        title,
        mediaKind: "image" as const,
        imageUrl,
        videoUrl: null,
        landingPageUrl,
        creator: typeof item.creator === "string" ? item.creator.slice(0, 500) : null,
        creatorUrl: safeHttps(item.creator_url),
        license,
        licenseVersion: typeof item.license_version === "string" ? item.license_version.slice(0, 40) : null,
        licenseUrl: safeHttps(item.license_url),
        sourcePublisher: typeof item.source === "string" ? item.source.slice(0, 255) : null,
        identityScore: identityMatch.score,
        identityStatus: identityMatch.status,
        identityReasons: identityMatch.reasons,
        rightsStatus: "unverified" as const
      }];
    }).sort((left, right) => right.identityScore - left.identityScore);
  } finally {
    clearTimeout(timeout);
  }
}
