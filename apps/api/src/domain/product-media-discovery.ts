/**
 * Extracts candidate public media URLs from HTML already obtained from a product page.
 *
 * This module deliberately does not perform network requests. Callers must fetch the
 * product page and each media URL through an SSRF-safe, timeout- and size-bounded
 * transport, then validate bytes before storing anything.
 */
export type ProductMediaKind = "image" | "video";

export interface ProductMediaCandidate {
  kind: ProductMediaKind;
  url: string;
  title?: string;
  source: "og" | "twitter" | "json-ld" | "html" | "catalog" | "shopee-json";
  importProvenance?: {
    provider: "shopee-affiliate-csv";
    sourceReference?: string;
    importedAt: string;
  };
}

export interface ProductMediaExtractionOptions {
  /** Maximum number of unique candidates returned. */
  maxCandidates?: number;
  /** URL of the product page; relative URLs are resolved against this origin. */
  pageUrl: string;
}

const DEFAULT_MAX_CANDIDATES = 20;
const MAX_HTML_CHARS = 2_000_000;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const isPublicHttpsUrl = (raw: string, base: URL): string | undefined => {
  try {
    const url = new URL(raw.trim(), base);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return undefined;
    // Reject IP literals here; the network transport must independently validate DNS
    // answers and every redirect before making outbound requests.
    if (host.includes(":") || IPV4_LITERAL.test(host)) return undefined;
    if (/[\u0000-\u001f\u007f]/.test(url.href)) return undefined;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
};

const decodeCodePoint = (raw: string, radix: number): string => {
  const codePoint = Number.parseInt(raw, radix);
  if (
    !Number.isInteger(codePoint) ||
    codePoint === 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
};

const decodeEntities = (value: string): string => value
  .replace(/&amp;/gi, "&")
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&lt;/gi, "<")
  .replace(/&gt;/gi, ">")
  .replace(/&#x([\da-f]{1,6});/gi, (_, hex: string) => decodeCodePoint(hex, 16))
  .replace(/&#(\d{1,7});/g, (_, dec: string) => decodeCodePoint(dec, 10));

const attrs = (tag: string): Map<string, string> => {
  const result = new Map<string, string>();
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    if (name && value !== undefined && !result.has(name)) result.set(name, decodeEntities(value));
  }
  return result;
};

const collectJsonLd = (value: unknown, add: (kind: ProductMediaKind, raw: string, source: ProductMediaCandidate["source"]) => void): void => {
  // JSON-LD is untrusted input. Walk iteratively and cap work to avoid deep recursion
  // or pathological object graphs consuming the API process.
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (pending.length > 0 && visited < 10_000) {
    const entry = pending.pop();
    if (!entry || !entry.value || typeof entry.value !== "object" || entry.depth > 64) continue;
    visited++;
    if (Array.isArray(entry.value)) {
      for (const child of entry.value) {
        if (child && typeof child === "object") pending.push({ value: child, depth: entry.depth + 1 });
      }
      continue;
    }
    const object = entry.value as Record<string, unknown>;
    const type = object["@type"];
    const types = (Array.isArray(type) ? type : [type]).filter((item): item is string => typeof item === "string");
    if (types.some((item) => /product|individualproduct/i.test(item))) {
      const images = object.image;
      for (const item of Array.isArray(images) ? images : images === undefined ? [] : [images]) {
        if (typeof item === "string") add("image", item, "json-ld");
        else if (item && typeof item === "object") {
          const imageObject = item as Record<string, unknown>;
          if (typeof imageObject.url === "string") add("image", imageObject.url, "json-ld");
          if (typeof imageObject.contentUrl === "string") add("image", imageObject.contentUrl, "json-ld");
        }
      }
      const video = object.video;
      for (const item of Array.isArray(video) ? video : video === undefined ? [] : [video]) {
        if (typeof item === "string") add("video", item, "json-ld");
        else if (item && typeof item === "object") {
          const videoObject = item as Record<string, unknown>;
          for (const key of ["contentUrl", "embedUrl", "url"]) {
            if (typeof videoObject[key] === "string") add("video", videoObject[key] as string, "json-ld");
          }
        }
      }
    }
    for (const child of Object.values(object)) {
      if (child && typeof child === "object") pending.push({ value: child, depth: entry.depth + 1 });
    }
  }
};

/** Extract candidate image/video URLs from public page metadata and product JSON-LD. */
export const extractProductMediaCandidates = (
  html: string,
  options: ProductMediaExtractionOptions
): ProductMediaCandidate[] => {
  if (typeof html !== "string" || html.length === 0 || html.length > MAX_HTML_CHARS) return [];
  let base: URL;
  try {
    base = new URL(options.pageUrl);
  } catch {
    return [];
  }
  if (base.protocol !== "https:" || base.username || base.password) return [];
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 100) {
    throw new Error("maxCandidates must be an integer between 1 and 100.");
  }

  const results: ProductMediaCandidate[] = [];
  const seen = new Set<string>();
  const add = (kind: ProductMediaKind, raw: string, source: ProductMediaCandidate["source"]): void => {
    const url = isPublicHttpsUrl(raw, base);
    if (!url) return;
    const key = `${kind}:${url}`;
    if (seen.has(key) || results.length >= maxCandidates) return;
    seen.add(key);
    results.push({ kind, url, source });
  };

  const metaPattern = /<meta\b[^>]*>/gi;
  for (const match of html.matchAll(metaPattern)) {
    const tag = match[0] ?? "";
    const attributes = attrs(tag);
    const property = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
    const content = attributes.get("content");
    if (!content) continue;
    if (["og:image", "og:image:url", "og:image:secure_url"].includes(property)) add("image", content, "og");
    else if (["twitter:image", "twitter:image:src"].includes(property)) add("image", content, "twitter");
    else if (["og:video", "og:video:url", "og:video:secure_url"].includes(property)) add("video", content, "og");
    else if (["twitter:player:stream"].includes(property)) add("video", content, "twitter");
  }

  const scriptPattern = /<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)[^>]*>([\s\S]*?)<\/script\s*>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const json = match[1]?.trim();
    if (!json) continue;
    try {
      collectJsonLd(JSON.parse(json) as unknown, add);
    } catch {
      // Malformed or partial JSON-LD must not prevent extraction from other metadata.
    }
  }

  // Last resort: public HTML image/video source attributes; do not fetch these here.
  const mediaTagPattern = /<(?:img|video|source)\b[^>]*>/gi;
  for (const match of html.matchAll(mediaTagPattern)) {
    const attributes = attrs(match[0] ?? "");
    const tag = (match[0] ?? "").slice(1).split(/[\s/>]/, 1)[0]?.toLowerCase();
    const src = attributes.get("src") ?? attributes.get("data-src") ?? attributes.get("data-original");
    if (src && tag === "img") add("image", src, "html");
    if (src && (tag === "video" || tag === "source")) add("video", src, "html");
    const srcset = attributes.get("srcset");
    if (srcset && tag === "img") {
      const first = srcset.split(",")[0]?.trim().split(/\s+/)[0];
      if (first) add("image", first, "html");
    }
  }


  // Scope Shopee gallery extraction to the product IDs encoded in the page URL.
  // A seller/recommendation widget's unrelated "images" array must never qualify.
  const productPath = base.pathname.match(/\/product\/(\d+)\/(\d+)/);
  if (productPath) {
    const expectedShopId = productPath[1] ?? "";
    const expectedItemId = productPath[2] ?? "";
    const productKey = /"product"\s*:\s*\{/gi;
    for (const match of html.matchAll(productKey)) {
      const objectStart = (match.index ?? 0) + match[0].lastIndexOf("{");
      let depth = 0;
      let inString = false;
      let escaped = false;
      let objectEnd = -1;
      for (let i = objectStart; i < Math.min(html.length, objectStart + 500_000); i++) {
        const ch = html[i] ?? "";
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) { objectEnd = i; break; }
      }
      if (objectEnd < 0) continue;
      const productObject = html.slice(objectStart, objectEnd + 1);
      const shopPattern = new RegExp('"shopid"\\s*:\\s*(?:"'+expectedShopId+'"|'+expectedShopId+')(?=\\s*[,}])', "i");
      const itemPattern = new RegExp('"itemid"\\s*:\\s*(?:"'+expectedItemId+'"|'+expectedItemId+')(?=\\s*[,}])', "i");
      if (!shopPattern.test(productObject) || !itemPattern.test(productObject)) continue;

      const arrayKey = /"(?:images|image_list|imageList)"\s*:\s*\[/gi;
      for (const arrayMatch of productObject.matchAll(arrayKey)) {
        const opening = (arrayMatch.index ?? 0) + arrayMatch[0].lastIndexOf("[");
        let arrayDepth = 0;
        let arrayInString = false;
        let arrayEscaped = false;
        let closing = -1;
        for (let i = opening; i < Math.min(productObject.length, opening + 100_000); i++) {
          const ch = productObject[i] ?? "";
          if (arrayInString) {
            if (arrayEscaped) arrayEscaped = false;
            else if (ch === "\\") arrayEscaped = true;
            else if (ch === '"') arrayInString = false;
            continue;
          }
          if (ch === '"') arrayInString = true;
          else if (ch === "[") arrayDepth++;
          else if (ch === "]" && --arrayDepth === 0) { closing = i; break; }
        }
        if (closing < 0) continue;
        const fragment = productObject.slice(opening + 1, closing);
        for (const item of fragment.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
          let raw = "";
          try { raw = JSON.parse('"'+(item[1] ?? "")+'"') as string; } catch { continue; }
          if (/^https:\/\//i.test(raw)) {
            try {
              const media = new URL(raw);
              const host = media.hostname.toLowerCase();
              if (media.protocol === "https:" && (host === "susercontent.com" || host.endsWith(".susercontent.com") ||
                  host === "shopeeusercontent.com" || host.endsWith(".shopeeusercontent.com"))) {
                add("image", media.toString(), "shopee-json");
              }
            } catch { /* Ignore malformed page data. */ }
          } else if (/^[A-Za-z0-9_-]{20,100}$/.test(raw)) {
            add("image", "https://down-id.img.susercontent.com/file/" + encodeURIComponent(raw), "shopee-json");
          }
        }
      }
    }
  }

  let pageTitle: string | undefined;
  for (const match of html.matchAll(metaPattern)) {
    const attributes = attrs(match[0] ?? "");
    const property = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
    const content = attributes.get("content")?.trim();
    if (content && ["og:title", "twitter:title"].includes(property)) {
      pageTitle = content;
      break;
    }
  }
  if (!pageTitle) {
    const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
    const rawTitle = titleMatch?.[1]?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (rawTitle) pageTitle = decodeEntities(rawTitle);
  }

  return pageTitle ? results.map((candidate) => ({ ...candidate, title: pageTitle })) : results;
};
