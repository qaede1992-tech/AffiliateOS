import { isIP } from "node:net";

export interface ShopeeImageSearchCandidate {
  mediaUrl: string;
  landingPageUrl: string;
  title: string;
  sourcePublisher: "Shopee";
}

export interface ShopeeImageSearchOptions {
  apiKey?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResults?: number;
}

interface BraveImageResult {
  title?: unknown;
  url?: unknown;
  properties?: { url?: unknown } | null;
}

interface BraveImageSearchResponse {
  results?: BraveImageResult[];
}

const MAX_BRAVE_IMAGE_SEARCH_RESPONSE_BYTES = 512_000;

const readBoundedJson = async (response: Response): Promise<unknown> => {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BRAVE_IMAGE_SEARCH_RESPONSE_BYTES) {
    throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search response exceeded the configured size limit.");
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BRAVE_IMAGE_SEARCH_RESPONSE_BYTES) {
      throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search response exceeded the configured size limit.");
    }
    try { return JSON.parse(text) as unknown; } catch {
      throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search returned invalid JSON.");
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BRAVE_IMAGE_SEARCH_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search response exceeded the configured size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search returned invalid JSON.");
  }
};

export class ShopeeImageSearchError extends Error {
  constructor(readonly code: "NOT_CONFIGURED" | "HTTP_ERROR" | "INVALID_RESPONSE" | "TIMEOUT", message: string) {
    super(message);
    this.name = "ShopeeImageSearchError";
  }
}

const isShopeeListingUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return url.protocol === "https:" && !url.username && !url.password &&
      (host === "shopee.co.id" || host.endsWith(".shopee.co.id")) &&
      (url.pathname.includes("/product/") || /-i\.\d+\.\d+/.test(url.pathname));
  } catch {
    return false;
  }
};

const isShopeeCdnImageUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const rawHost = url.hostname.toLowerCase().replace(/\.$/, "");
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && isIP(host) === 0 &&
      (host === "susercontent.com" || host.endsWith(".susercontent.com"));
  } catch {
    return false;
  }
};

/**
 * Finds image URLs indexed from public Shopee listing pages. This adapter only
 * returns discovery leads; callers must persist them as pending candidates.
 * It never downloads media, bypasses access controls, or asserts usage rights.
 */
export const searchShopeeImageCandidates = async (
  productName: string,
  options: ShopeeImageSearchOptions = {}
): Promise<ShopeeImageSearchCandidate[]> => {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) throw new ShopeeImageSearchError("NOT_CONFIGURED", "Brave Image Search is not configured.");
  const queryName = productName.trim().replace(/\s+/g, " ").slice(0, 250);
  if (!queryName) return [];

  const endpoint = options.endpoint ?? "https://api.search.brave.com/res/v1/images/search";
  const endpointUrl = new URL(endpoint);
  if (endpointUrl.protocol !== "https:" || endpointUrl.hostname !== "api.search.brave.com") {
    throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search endpoint must use the official HTTPS host.");
  }
  endpointUrl.searchParams.set("q", `site:shopee.co.id ${queryName}`);
  endpointUrl.searchParams.set("country", "ID");
  endpointUrl.searchParams.set("search_lang", "id");
  endpointUrl.searchParams.set("count", String(Math.max(1, Math.min(20, options.maxResults ?? 10))));
  endpointUrl.searchParams.set("safesearch", "strict");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1000, Math.min(10000, options.timeoutMs ?? 6000)));
  try {
    const response = await (options.fetchImpl ?? fetch)(endpointUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": apiKey
      },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new ShopeeImageSearchError("HTTP_ERROR", `Brave Image Search returned HTTP ${response.status}.`);
    }
    const payload = await readBoundedJson(response) as BraveImageSearchResponse;
    if (!payload || !Array.isArray(payload.results)) {
      throw new ShopeeImageSearchError("INVALID_RESPONSE", "Brave Image Search response did not contain a results array.");
    }

    const candidates: ShopeeImageSearchCandidate[] = [];
    const seen = new Set<string>();
    for (const result of payload.results) {
      if (!isShopeeListingUrl(result.url) || !isShopeeCdnImageUrl(result.properties?.url)) continue;
      const mediaUrl = new URL(result.properties.url).toString();
      const landingPageUrl = new URL(result.url).toString();
      const key = `${landingPageUrl}| ${mediaUrl}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        mediaUrl,
        landingPageUrl,
        title: typeof result.title === "string" && result.title.trim()
          ? result.title.trim().slice(0, 500)
          : queryName,
        sourcePublisher: "Shopee"
      });
      if (candidates.length >= Math.max(1, Math.min(20, options.maxResults ?? 10))) break;
    }
    return candidates;
  } catch (error) {
    if (error instanceof ShopeeImageSearchError) throw error;
    if (controller.signal.aborted) {
      throw new ShopeeImageSearchError("TIMEOUT", "Brave Image Search request timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};
